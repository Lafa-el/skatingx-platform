// Trusted catalog review and publish. Admin SDK only.
//
// The default path runs against the Firestore emulator and refuses a project
// id that does not start with demo-. Production is a separate gated path and
// is not opened by importing this file.
//
// The CLI (main()) is the only supported production entry point. The exported
// functions must not be called directly with a production database outside it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

import {
  allowedProductionServiceAccounts,
  EXPECTED_DATABASE_ID,
  PRODUCTION_PROJECT_ID,
  assertExecutionTarget,
  assertServiceAccountIdentity,
  confirmPolicyOpsProject,
  identityFromAdcPayload,
  readPolicyOpsConfirmation,
} from "./import-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
await register(pathToFileURL(path.join(here, "typescript-loader.mjs")).href, { parentURL: import.meta.url });

const {
  contentChecksumPayload,
  nextContentVersion,
  publishCatalogVersion,
  revokeCatalogApproval,
} = await import("../../packages/training-catalog/src/catalog-object.ts");
const { canonicalCatalogJson } = await import("../../packages/training-catalog/src/canonical-json.ts");
const { checkPublishedBinding } = await import("../../packages/training-catalog/src/validate.ts");
const { computeCatalogChecksum } = await import("../../packages/training-catalog/src/checksum.ts");
const { CONDITIONAL_SAFETY_OBJECT_IDS, evaluateSafety } = await import("../../packages/training-catalog/src/safety-evaluate.ts");
const { parseSafetyPolicy } = await import("../../packages/training-catalog/src/safety-policy.ts");

const ROOT = "artifacts/skatingx-production";
const OBJECTS = "trainingCatalogObjects";
const RELEASES = "trainingCatalogReleases";
const LINKS = "trainingCatalogLinks";
const PUBLIC_LINKS = "trainingCatalogPublicLinks";
const AUDIT = "trainingCatalogAuditLogs";
const POLICIES = "trainingCatalogSafetyPolicies";
const POINTERS = "trainingCatalogSafetyPolicyPointers";
const KNOWLEDGE_ARTICLES = "trainingCatalogKnowledgeArticles";
const EDITOR_ACTIONS = new Set(["create", "edit", "import"]);
// The only import run that produced the 257 catalog objects.
// Document ids are imp-${INITIAL_IMPORT_RUN_ID}-{objectId}. Do not scatter the run id.
export const INITIAL_IMPORT_RUN_ID = "initial-20261115";
const CONTENT_HASH_OMIT = new Set([
  "status",
  "reviewStatus",
  "reviewer",
  "reviewedAt",
  "publishedAt",
  "reviewedContentSha256",
]);

function canonical(value) {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function contentHash(doc) {
  const body = {};
  for (const key of Object.keys(doc)) {
    if (!CONTENT_HASH_OMIT.has(key)) body[key] = doc[key];
  }
  return createHash("sha256").update(canonical(body)).digest("hex");
}

function assertReviewedContent(doc) {
  if (typeof doc.reviewedContentSha256 !== "string" || contentHash(doc) !== doc.reviewedContentSha256) {
    throw new Error("content changed since review");
  }
}

function collectionPath(name) {
  return `${ROOT}/${name}`;
}

function objectPath(objectId) {
  return `${collectionPath(OBJECTS)}/${objectId}`;
}

function versionPath(objectId, contentVersion) {
  return `${objectPath(objectId)}/versions/${contentVersion}`;
}

function releaseDocId(objectId, contentVersion) {
  return `rel-${objectId}-${contentVersion}`;
}

function nowIso() {
  return new Date().toISOString();
}

export function assertCatalogProject(projectId) {
  if (typeof projectId !== "string" || !projectId.startsWith("demo-")) {
    throw new Error("refusing to run: project id must start with demo-");
  }
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("refusing to run: FIRESTORE_EMULATOR_HOST is not set");
  }
}

export function projectIdOf(db) {
  // firebase-admin 14.5.0 / @google-cloud/firestore 9.3.1 stores the app project
  // on the client as projectId (_projectId). _settings.projectId is not set on
  // every production client, so the env fallback alone is not the project check.
  if (db != null && typeof db === "object") {
    try {
      if (typeof db.projectId === "string" && db.projectId !== "") return db.projectId;
    } catch {
      // The getter throws until _projectId is assigned.
    }
    if (typeof db._projectId === "string" && db._projectId !== "") return db._projectId;
    const settings = db._settings;
    if (settings && typeof settings.projectId === "string" && settings.projectId !== "") {
      return settings.projectId;
    }
  }
  return process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
}

function assertDemoProject(db) {
  assertCatalogProject(projectIdOf(db));
}

export function assertProductionProject(db) {
  if (projectIdOf(db) !== PRODUCTION_PROJECT_ID) {
    throw new Error("refusing to run: production project id must be skatingx-prod");
  }
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (typeof emulatorHost === "string" && emulatorHost.trim() !== "") {
    throw new Error("refusing to run: FIRESTORE_EMULATOR_HOST must be unset for production");
  }
}

function assertFlowProject(db, target = "emulator") {
  if (target === "production") assertProductionProject(db);
  else assertDemoProject(db);
}

function requireText(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

function isTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

async function readDoc(db, docPath) {
  const snap = await db.doc(docPath).get();
  return snap.exists ? snap.data() : null;
}

function recomputeChecksum(snapshot) {
  const input = {
    localeContent: snapshot.localeContent,
    taxonomy: snapshot.taxonomy,
    refs: snapshot.refs,
    legacyAttributes: snapshot.legacyAttributes,
    schemaVersion: snapshot.schemaVersion,
  };
  if (snapshot.supersedesVersion !== undefined) input.supersedesVersion = snapshot.supersedesVersion;
  return computeCatalogChecksum(contentChecksumPayload(input));
}

export function importAuditId(objectId) {
  return `imp-${INITIAL_IMPORT_RUN_ID}-${objectId}`;
}

// `edit` writes this document in the same transaction as the new snapshot.
// Required fields: action "edit" (never "import"); non-empty actor and operator;
// target { collection: trainingCatalogObjects, id, contentVersion };
// checksum equal to recomputeChecksum of the new snapshot; at; and
// supersedesAuditId naming the import audit or the previous edit audit.
// It must not copy or imitate the import audit. The parent and older snapshots
// stay untouched. Being in PRODUCTION_COMMANDS does not authorize a production run.
export function editRecordId(objectId, contentVersion) {
  return `edit-${objectId}--${contentVersion}`;
}

function editorEvidence(data, label, objectId, contentVersion, snapshot) {
  if (!data || typeof data !== "object") throw new Error(`${label} does not exist`);
  if (!EDITOR_ACTIONS.has(data.action)) throw new Error(`${label} action is not an editor action`);
  if (typeof data.actor !== "string" || data.actor.trim() === "") throw new Error(`${label} actor is missing`);
  if (typeof data.operator !== "string" || data.operator.trim() === "") throw new Error(`${label} operator is missing`);
  if (typeof data.at !== "string" || data.at.trim() === "") throw new Error(`${label} timestamp is missing`);
  if (data.target?.collection !== OBJECTS || data.target?.id !== objectId) {
    throw new Error(`${label} target does not match the object`);
  }
  if (data.target?.contentVersion !== contentVersion) throw new Error(`${label} contentVersion does not match`);
  if (data.checksum !== recomputeChecksum(snapshot)) throw new Error(`${label} checksum does not match content`);
  return data.actor.trim();
}

// Last editor is fixed gets, never a collection query.
// 1. edit-{objectId}--{contentVersion}, when present, is the last editor.
//    An invalid edit record rejects. It does not fall through to the import.
// 2. A snapshot with supersedesVersion is an edited version. A missing edit
//    record rejects. It does not fall through to the import audit.
// 3. Otherwise imp-${INITIAL_IMPORT_RUN_ID}-{objectId} is the last editor,
//    and only when its contentVersion and checksum still match this snapshot.
async function resolveLastEditor(get, objectId, contentVersion, snapshot) {
  const editSnap = await get(`${collectionPath(AUDIT)}/${editRecordId(objectId, contentVersion)}`);
  if (editSnap.exists) {
    const data = editSnap.data();
    if (data?.action === "import") throw new Error("edit audit must not reuse an import action");
    if (typeof data?.supersedesAuditId !== "string" || data.supersedesAuditId.trim() === "") {
      throw new Error("edit audit does not name the audit it supersedes");
    }
    return editorEvidence(data, "edit audit", objectId, contentVersion, snapshot);
  }
  if (snapshot.supersedesVersion !== undefined) throw new Error("edit audit does not exist");
  const importSnap = await get(`${collectionPath(AUDIT)}/${importAuditId(objectId)}`);
  if (!importSnap.exists) throw new Error("import audit does not exist");
  const data = importSnap.data();
  if (data?.runId !== INITIAL_IMPORT_RUN_ID) throw new Error("import audit runId does not match initial-20261115");
  return editorEvidence(data, "import audit", objectId, contentVersion, snapshot);
}

const EDIT_CONTENT_FIELDS = ["localeContent", "taxonomy", "refs", "legacyAttributes", "schemaVersion"];
const MAX_VERSION_HOPS = 32;

function catalogEditContent(content) {
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    throw new Error("content is required");
  }
  for (const key of Object.keys(content)) {
    if (!EDIT_CONTENT_FIELDS.includes(key)) throw new Error(`content field ${key} is not part of an edit`);
  }
  for (const key of EDIT_CONTENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(content, key)) throw new Error(`${key} is required`);
  }
  if (content.localeContent === null || typeof content.localeContent !== "object" || Array.isArray(content.localeContent)) {
    throw new Error("localeContent is required");
  }
  if (content.taxonomy === null || typeof content.taxonomy !== "object" || Array.isArray(content.taxonomy)) {
    throw new Error("taxonomy is required");
  }
  if (!Array.isArray(content.refs)) throw new Error("refs is required");
  if (
    content.legacyAttributes === null ||
    typeof content.legacyAttributes !== "object" ||
    Array.isArray(content.legacyAttributes)
  ) {
    throw new Error("legacyAttributes is required");
  }
  if (typeof content.schemaVersion !== "number" || !Number.isInteger(content.schemaVersion) || content.schemaVersion < 1) {
    throw new Error("schemaVersion is required");
  }
  return {
    localeContent: content.localeContent,
    taxonomy: content.taxonomy,
    refs: content.refs,
    legacyAttributes: content.legacyAttributes,
    schemaVersion: content.schemaVersion,
  };
}

function contentIdentity(content) {
  return canonicalCatalogJson({
    localeContent: content.localeContent,
    taxonomy: content.taxonomy,
    refs: content.refs,
    legacyAttributes: content.legacyAttributes,
    schemaVersion: content.schemaVersion,
  });
}

async function resolveEditTarget(get, objectId, parent) {
  if (typeof parent.contentVersion !== "string" || parent.contentVersion.trim() === "") {
    throw new Error("parent contentVersion is missing");
  }
  const parentVersion = parent.contentVersion;
  let latest = parentVersion;
  let latestSnap = await get(versionPath(objectId, latest));
  if (!latestSnap.exists) throw new Error("snapshot does not exist");
  for (let hop = 0; hop < MAX_VERSION_HOPS; hop += 1) {
    const nextVersion = nextContentVersion(latest);
    const nextSnap = await get(versionPath(objectId, nextVersion));
    if (!nextSnap.exists) return { parentVersion, latest, latestSnap, nextVersion };
    latest = nextVersion;
    latestSnap = nextSnap;
  }
  throw new Error("contentVersion chain is too long");
}

async function supersedesAuditIdFor(get, objectId, previousVersion, parentVersion) {
  const editId = editRecordId(objectId, previousVersion);
  const editSnap = await get(`${collectionPath(AUDIT)}/${editId}`);
  if (editSnap.exists) {
    const data = editSnap.data();
    if (data?.action === "import") throw new Error("edit audit must not reuse an import action");
    if (data?.action !== "edit" && data?.action !== "create") {
      throw new Error("previous edit audit action is not an editor action");
    }
    return editId;
  }
  if (previousVersion !== parentVersion) throw new Error("previous edit audit does not exist");
  const importSnap = await get(`${collectionPath(AUDIT)}/${importAuditId(objectId)}`);
  if (!importSnap.exists) throw new Error("import audit does not exist");
  const data = importSnap.data();
  if (data?.runId !== INITIAL_IMPORT_RUN_ID) throw new Error("import audit runId does not match initial-20261115");
  return importAuditId(objectId);
}

async function assertExistingEditAudit(get, objectId, contentVersion, snapshot) {
  const snap = await get(`${collectionPath(AUDIT)}/${editRecordId(objectId, contentVersion)}`);
  if (!snap.exists) throw new Error("edit audit does not exist");
  const data = snap.data();
  if (data?.action !== "edit") throw new Error("edit audit must not reuse an import action");
  if (typeof data?.supersedesAuditId !== "string" || data.supersedesAuditId.trim() === "") {
    throw new Error("edit audit does not name the audit it supersedes");
  }
  if (data.checksum !== recomputeChecksum(snapshot)) throw new Error("edit audit checksum does not match content");
}

// Creates the next contentVersion. The transaction writes only the new snapshot
// and its edit audit. The parent and every older snapshot are read, never written.
// A repeat of the same content is a no-op. A different content starts the next version.
export async function editCatalogVersion(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "edit");
  const objectId = input?.objectId;
  const actor = input?.actor;
  const target = auditTarget(OBJECTS, typeof objectId === "string" ? objectId : "(missing)");
  try {
    const id = requireText(objectId, "objectId");
    const editor = requireText(actor, "actor");
    const content = catalogEditContent(input?.content);
    return await db.runTransaction(async (tx) => {
      const get = (docPath) => tx.get(db.doc(docPath));
      const parentSnap = await get(objectPath(id));
      if (!parentSnap.exists) throw new Error("parent does not exist");
      const parent = parentSnap.data();
      if (!parent) throw new Error("parent does not exist");
      const found = await resolveEditTarget(get, id, parent);
      const latest = found.latestSnap.data();
      if (!latest) throw new Error("snapshot does not exist");
      if (found.latest !== found.parentVersion && contentIdentity(latest) === contentIdentity(content)) {
        await assertExistingEditAudit(get, id, found.latest, latest);
        return { contentVersion: found.latest, idempotent: true };
      }
      const supersedesAuditId = await supersedesAuditIdFor(get, id, found.latest, found.parentVersion);
      const snapshot = {
        contentVersion: found.nextVersion,
        status: "draft",
        reviewStatus: "pending",
        localeContent: content.localeContent,
        taxonomy: content.taxonomy,
        refs: content.refs,
        legacyAttributes: content.legacyAttributes,
        schemaVersion: content.schemaVersion,
        supersedesVersion: found.latest,
      };
      snapshot.checksum = recomputeChecksum(snapshot);
      tx.create(db.doc(versionPath(id, found.nextVersion)), snapshot);
      tx.create(db.doc(`${collectionPath(AUDIT)}/${editRecordId(id, found.nextVersion)}`), {
        action: "edit",
        actor: editor,
        operator,
        at: nowIso(),
        target: { collection: OBJECTS, id, contentVersion: found.nextVersion },
        checksum: snapshot.checksum,
        supersedesAuditId,
        result: "ok",
      });
      return { contentVersion: found.nextVersion, idempotent: false };
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, "edit", actor, target, error, operator);
  }
}

async function writeAudit(db, entry) {
  const ref = db.collection(collectionPath(AUDIT)).doc();
  await ref.set(entry);
  return ref.id;
}

function operatorField(operator) {
  if (typeof operator !== "string" || operator.trim() === "") return {};
  return { operator };
}

async function reject(db, action, actor, target, error, operator) {
  const original = error instanceof Error ? error : new Error(String(error));
  try {
    await writeAudit(db, {
      action,
      actor: typeof actor === "string" && actor.trim() !== "" ? actor.trim() : "(missing)",
      target,
      at: nowIso(),
      detail: original.message,
      result: "rejected",
      ...operatorField(operator),
    });
  } catch (auditError) {
    // Keep the original failure as the message and on the audit error, then surface the audit
    // write failure. Either way this throws, so a failed audit write cannot look like success.
    if (auditError instanceof Error && auditError.cause === undefined) {
      auditError.cause = original;
    }
    throw new Error(original.message, { cause: auditError });
  }
  throw original;
}

function auditTarget(collection, id, contentVersion) {
  const target = { collection, id };
  if (contentVersion !== undefined) target.contentVersion = contentVersion;
  return target;
}

export async function reviewCatalogVersion(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "review");
  const objectId = input.objectId;
  const contentVersion = input.contentVersion;
  const target = auditTarget(OBJECTS, objectId, contentVersion);
  try {
    requireText(objectId, "objectId");
    requireText(contentVersion, "contentVersion");
    const reviewer = requireText(input.reviewer, "reviewer");
    const expectedDigest = requireText(input.expectedContentSha256, "expectedContentSha256");
    if (input.decision !== "approved" && input.decision !== "rejected") {
      throw new Error("decision must be approved or rejected");
    }
    await db.runTransaction(async (tx) => {
      const get = (docPath) => tx.get(db.doc(docPath));
      const snap = await get(versionPath(objectId, contentVersion));
      if (!snap.exists) throw new Error("snapshot does not exist");
      const snapshot = snap.data();
      if (!snapshot) throw new Error("snapshot does not exist");
      if (snapshot.status !== "draft") throw new Error("snapshot status must be draft");
      if (snapshot.reviewStatus !== "pending" && snapshot.reviewStatus !== "rejected") {
        throw new Error("reviewStatus must be pending or rejected");
      }
      if (contentHash(snapshot) !== expectedDigest) throw new Error("content changed since review");
      const editor = await resolveLastEditor(get, objectId, contentVersion, snapshot);
      if (editor === reviewer) throw new Error("reviewer matches the last editor");
      const reviewedAt = nowIso();
      tx.update(db.doc(versionPath(objectId, contentVersion)), {
        reviewStatus: input.decision,
        reviewer,
        reviewedAt,
        reviewedContentSha256: expectedDigest,
      });
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action: "review",
        actor: reviewer,
        target,
        at: reviewedAt,
        detail: input.decision,
        result: "ok",
        reviewedContentSha256: expectedDigest,
        ...operatorField(operator),
      });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, "review", input.reviewer, target, error, operator);
  }
}

function publishedParent(parent, snapshot, publishedAt) {
  const next = {
    id: parent.id,
    kind: parent.kind,
    sportId: parent.sportId,
    localeContent: snapshot.localeContent,
    taxonomy: snapshot.taxonomy,
    refs: snapshot.refs,
    legacyAttributes: snapshot.legacyAttributes,
    schemaVersion: snapshot.schemaVersion,
    contentVersion: snapshot.contentVersion,
    status: "published",
    reviewStatus: snapshot.reviewStatus,
    reviewer: snapshot.reviewer,
    reviewedAt: snapshot.reviewedAt,
    checksum: snapshot.checksum,
    publishedVersion: snapshot.contentVersion,
    createdAt: typeof parent.createdAt === "string" ? parent.createdAt : publishedAt,
    updatedAt: publishedAt,
  };
  if (snapshot.supersedesVersion !== undefined) next.supersedesVersion = snapshot.supersedesVersion;
  if (parent.disciplineId !== undefined) next.disciplineId = parent.disciplineId;
  if (parent.sourceLegacyId !== undefined) next.sourceLegacyId = parent.sourceLegacyId;
  return next;
}

function releaseBody(snapshot, objectId, notes, publishedAt) {
  const release = {
    objectId,
    contentVersion: snapshot.contentVersion,
    checksum: snapshot.checksum,
    publishedVersion: snapshot.contentVersion,
    status: "published",
    reviewStatus: "approved",
    reviewer: snapshot.reviewer,
    reviewedAt: snapshot.reviewedAt,
    createdAt: publishedAt,
  };
  if (typeof notes === "string" && notes !== "") release.notes = notes;
  return release;
}

function isSamePublishedRelease(release, snapshot, objectId) {
  return (
    release !== null &&
    release.objectId === objectId &&
    release.contentVersion === snapshot.contentVersion &&
    release.publishedVersion === snapshot.contentVersion &&
    release.checksum === snapshot.checksum &&
    release.status === "published"
  );
}

function assertChecksum(snapshot) {
  let recomputed;
  try {
    recomputed = recomputeChecksum(snapshot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`checksum input is not canonical JSON: ${message}`, { cause: error });
  }
  if (recomputed !== snapshot.checksum) throw new Error("checksum does not match content");
}

function assertSafetyFlag(value, label) {
  if (value?.legacyAttributes?.safetyFlag === "review_required") {
    throw new Error(`safetyFlag review_required blocks publish${label ? `: ${label}` : ""}`);
  }
}

// Drill documents have no refs to exercises. Master has Block to Drill edges only.
// This check does not infer whether a Drill contains EX-L039, EX-L078, EX-L079, or
// EX-L080. A later pilot list has to confirm that against the source workbook.
async function assertPublishedDrill(get, ref) {
  if (typeof ref?.id !== "string" || ref.id.trim() === "") throw new Error("catalog ref is missing an id");
  const id = ref.id.trim();
  if (typeof ref.contentVersion !== "string" || ref.contentVersion.trim() === "") {
    throw new Error(`referenced drill ${id} is missing contentVersion`);
  }
  const snap = await get(objectPath(id));
  if (!snap.exists) throw new Error(`referenced drill ${id} does not exist`);
  const drill = snap.data();
  if (!drill) throw new Error(`referenced drill ${id} does not exist`);
  if (drill.kind !== "drill") throw new Error(`referenced ${id} is not a drill`);
  if (drill.contentVersion !== ref.contentVersion) {
    throw new Error(`referenced drill ${id} contentVersion does not match`);
  }
  if (drill.status !== "published") throw new Error(`referenced drill ${id} is not published`);
  if (drill.reviewStatus !== "approved") throw new Error(`referenced drill ${id} reviewStatus is not approved`);
  if (typeof drill.publishedVersion !== "string" || drill.publishedVersion !== ref.contentVersion) {
    throw new Error(`referenced drill ${id} publishedVersion does not match`);
  }
  assertSafetyFlag(drill, id);
  const versionSnap = await get(versionPath(id, drill.publishedVersion));
  if (!versionSnap.exists) throw new Error(`referenced drill ${id} published snapshot does not exist`);
  const version = versionSnap.data();
  if (!version) throw new Error(`referenced drill ${id} published snapshot does not exist`);
  if (version.status !== "published" || version.contentVersion !== drill.publishedVersion) {
    throw new Error(`referenced drill ${id} published snapshot is not published`);
  }
  assertChecksum(version);
  if (version.checksum !== drill.checksum) {
    throw new Error(`referenced drill ${id} checksum does not match the published snapshot`);
  }
  assertReviewedContent(version);
  assertSafetyFlag(version, id);
}

async function assertPublishReferences(get, parent, snapshot) {
  assertSafetyFlag(snapshot);
  if (parent.kind !== "block") return;
  const refs = Array.isArray(snapshot.refs) ? snapshot.refs : [];
  for (const ref of refs) await assertPublishedDrill(get, ref);
}

async function assertReadyToPublish(get, objectId, contentVersion, snapshot, parent, release) {
  if (snapshot.contentVersion !== contentVersion) {
    throw new Error("snapshot contentVersion does not match the path");
  }
  if (snapshot.status !== "draft") throw new Error("snapshot status must be draft");
  // Frozen check: draft + approved + a real reviewer and reviewedAt. Caller fields are ignored.
  publishCatalogVersion(snapshot);
  if (parent.status !== "draft" && parent.status !== "published") {
    throw new Error("parent status must be draft or published");
  }
  if (parent.status === "published" && parent.publishedVersion === contentVersion) {
    throw new Error("publishedVersion conflicts with this contentVersion");
  }
  assertChecksum(snapshot);
  assertReviewedContent(snapshot);
  const editor = await resolveLastEditor(get, objectId, contentVersion, snapshot);
  if (editor === String(snapshot.reviewer).trim()) throw new Error("reviewer matches the last editor");
  await assertPublishReferences(get, parent, snapshot);
  if (release !== null && !isSamePublishedRelease(release, snapshot, objectId)) {
    throw new Error("release does not match the version being published");
  }
}

async function validatePublish(db, input) {
  const { objectId, contentVersion } = input;
  const get = (docPath) => db.doc(docPath).get();
  const snapshotSnap = await get(versionPath(objectId, contentVersion));
  if (!snapshotSnap.exists) throw new Error("snapshot does not exist");
  const snapshot = snapshotSnap.data();
  if (!snapshot) throw new Error("snapshot does not exist");
  const parentSnap = await get(objectPath(objectId));
  if (!parentSnap.exists) throw new Error("parent does not exist");
  const parent = parentSnap.data();
  if (!parent) throw new Error("parent does not exist");
  const releaseSnap = await get(`${collectionPath(RELEASES)}/${releaseDocId(objectId, contentVersion)}`);
  const release = releaseSnap.exists ? releaseSnap.data() ?? null : null;

  // Already published and bound: do not write again, including the success audit.
  if (
    snapshot.status === "published" &&
    parent.status === "published" &&
    parent.publishedVersion === contentVersion &&
    parent.contentVersion === contentVersion &&
    isSamePublishedRelease(release, snapshot, objectId) &&
    checkPublishedBinding(parent, snapshot).length === 0
  ) {
    return { idempotent: true };
  }

  await assertReadyToPublish(get, objectId, contentVersion, snapshot, parent, release);
  return { idempotent: false, publishedSnapshot: publishCatalogVersion(snapshot) };
}

export async function publishCatalogVersionFlow(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "publish");
  const actor = requireText(input.reviewer, "reviewer");
  const objectId = requireText(input.objectId, "objectId");
  const contentVersion = requireText(input.contentVersion, "contentVersion");
  const target = auditTarget(OBJECTS, objectId, contentVersion);
  let plan;
  try {
    plan = await validatePublish(db, { objectId, contentVersion });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, "publish", actor, target, error, operator);
  }
  if (plan.idempotent) return;

  const publishedAt = nowIso();
  try {
    await db.runTransaction(async (tx) => {
      const get = (docPath) => tx.get(db.doc(docPath));
      const snapshotSnap = await get(versionPath(objectId, contentVersion));
      const parentSnap = await get(objectPath(objectId));
      if (!snapshotSnap.exists || !parentSnap.exists) throw new Error("snapshot or parent disappeared");
      const snapshot = snapshotSnap.data();
      const parent = parentSnap.data();
      if (!snapshot || !parent) throw new Error("snapshot or parent disappeared");
      const releaseSnap = await get(`${collectionPath(RELEASES)}/${releaseDocId(objectId, contentVersion)}`);
      const release = releaseSnap.exists ? releaseSnap.data() ?? null : null;
      await assertReadyToPublish(get, objectId, contentVersion, snapshot, parent, release);
      const publishedSnapshot = publishCatalogVersion(snapshot);
      const nextParent = publishedParent(parent, snapshot, publishedAt);
      tx.set(db.doc(objectPath(objectId)), nextParent);
      tx.update(db.doc(versionPath(objectId, contentVersion)), { status: "published" });
      tx.set(
        db.doc(`${collectionPath(RELEASES)}/${releaseDocId(objectId, contentVersion)}`),
        releaseBody(snapshot, objectId, input.notes, publishedAt),
      );
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action: "publish",
        actor,
        target,
        at: publishedAt,
        result: "ok",
        reviewedContentSha256: snapshot.reviewedContentSha256,
        ...operatorField(operator),
        ...(typeof input.notes === "string" && input.notes !== "" ? { detail: input.notes } : {}),
      });
      const bindingErrors = checkPublishedBinding(nextParent, publishedSnapshot);
      if (bindingErrors.length > 0) {
        throw new Error(`published binding failed: ${bindingErrors.join("; ")}`);
      }
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, "publish", actor, target, error, operator);
  }
}

export async function withdrawCatalogVersion(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const actor = requireText(input.actor, "actor");
  const objectId = requireText(input.objectId, "objectId");
  const contentVersion = requireText(input.contentVersion, "contentVersion");
  const target = auditTarget(OBJECTS, objectId, contentVersion);
  const parent = await readDoc(db, objectPath(objectId));
  try {
    if (parent === null) throw new Error("parent does not exist");
    if (parent.status !== "published" || parent.publishedVersion !== contentVersion) {
      throw new Error("withdraw requires a published parent pointing at this version");
    }
  } catch (error) {
    await reject(db, "withdraw", actor, target, error);
  }
  const withdrawnAt = nowIso();
  try {
    await db.runTransaction(async (tx) => {
    const parentSnap = await tx.get(db.doc(objectPath(objectId)));
    const fresh = parentSnap.data();
    if (
      !parentSnap.exists ||
      fresh.status !== "published" ||
      fresh.publishedVersion !== contentVersion
    ) {
      throw new Error("withdraw requires a published parent pointing at this version");
    }
    tx.update(db.doc(objectPath(objectId)), {
      status: "deprecated",
      publishedVersion: FieldValue.delete(),
      updatedAt: withdrawnAt,
    });
    tx.set(db.collection(collectionPath(AUDIT)).doc(), {
      action: "withdraw",
      actor,
      target,
      at: withdrawnAt,
      result: "ok",
    });
  });
  } catch (error) {
    await reject(db, "withdraw", actor, target, error);
  }
}

export async function revokeCatalogApprovalFlow(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const actor = requireText(input.actor, "actor");
  const objectId = requireText(input.objectId, "objectId");
  const contentVersion = requireText(input.contentVersion, "contentVersion");
  const target = auditTarget(OBJECTS, objectId, contentVersion);
  const parent = await readDoc(db, objectPath(objectId));
  const snapshot = await readDoc(db, versionPath(objectId, contentVersion));
  let revoked;
  try {
    if (parent === null) throw new Error("parent does not exist");
    if (snapshot === null) throw new Error("snapshot does not exist");
    revoked = revokeCatalogApproval(parent);
  } catch (error) {
    await reject(db, "revoke", actor, target, error);
  }
  const revokedAt = nowIso();
  const batch = db.batch();
  batch.set(db.doc(objectPath(objectId)), revoked);
  batch.update(db.doc(versionPath(objectId, contentVersion)), {
    status: "draft",
    reviewStatus: "pending",
    reviewer: FieldValue.delete(),
    reviewedAt: FieldValue.delete(),
  });
  batch.set(db.collection(collectionPath(AUDIT)).doc(), {
    action: "revoke",
    actor,
    target,
    at: revokedAt,
    result: "ok",
  });
  try {
    await batch.commit();
  } catch (error) {
    await reject(db, "revoke", actor, target, error);
  }
}

async function reviewRecord(db, collectionName, id, reviewer, decision, action, flowTarget, operator, expectedContentSha256, validate) {
  assertFlowProject(db, flowTarget);
  const target = auditTarget(collectionName, id);
  try {
    requireText(id, "id");
    const reviewerId = requireText(reviewer, "reviewer");
    const expectedDigest = requireText(expectedContentSha256, "expectedContentSha256");
    if (decision !== "approved" && decision !== "rejected") {
      throw new Error("decision must be approved or rejected");
    }
    const docPath = `${collectionPath(collectionName)}/${id}`;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(db.doc(docPath));
      if (!snap.exists) throw new Error("document does not exist");
      const current = snap.data();
      if (current === undefined) throw new Error("document does not exist");
      if (current.status !== undefined && current.status !== "draft") {
        throw new Error("status must be draft");
      }
      // A missing field is the initial pending state. null, "", and any other value are not.
      if (
        current.reviewStatus !== undefined &&
        current.reviewStatus !== "pending" &&
        current.reviewStatus !== "rejected"
      ) {
        throw new Error("reviewStatus must be pending or rejected");
      }
      validate?.(current);
      if (contentHash(current) !== expectedDigest) throw new Error("content changed since review");
      const reviewedAt = nowIso();
      tx.update(db.doc(docPath), {
        reviewStatus: decision,
        reviewer: reviewerId,
        reviewedAt,
        reviewedContentSha256: expectedDigest,
      });
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action,
        actor: reviewerId,
        target,
        at: reviewedAt,
        detail: decision,
        result: "ok",
        reviewedContentSha256: expectedDigest,
        ...operatorField(operator),
      });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, action, reviewer, target, error, operator);
  }
}

function assertPolicyIdentity(current, policyId, policyVersion) {
  if (
    typeof current.policyId !== "string" ||
    current.policyId !== policyId ||
    typeof current.policyVersion !== "string" ||
    current.policyVersion !== policyVersion
  ) {
    throw new Error("policyId or policyVersion does not match the policy document");
  }
}

export async function reviewCatalogLink(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const expectedContentSha256 = requireText(input.expectedContentSha256, "expectedContentSha256");
  await reviewRecord(
    db,
    LINKS,
    input.academyItemId,
    input.reviewer,
    input.decision,
    "link_review",
    options.target,
    options.operator,
    expectedContentSha256,
  );
}

export async function reviewKnowledgeArticle(db, input, options = {}) {
  const operator = operatorForWrite(db, options, false, "article-review");
  const expectedContentSha256 = requireText(input.expectedContentSha256, "expectedContentSha256");
  await reviewRecord(
    db,
    KNOWLEDGE_ARTICLES,
    input.articleId,
    input.reviewer,
    input.decision,
    "article_review",
    options.target,
    operator,
    expectedContentSha256,
  );
}

export function policyDocId(policyId, policyVersion) {
  return `${policyId}--v${policyVersion}`;
}

export async function reviewSafetyPolicy(db, input, options = {}) {
  const operator = operatorForWrite(db, options, false, "policy-review");
  const policyId = requireText(input.policyId, "policyId");
  const policyVersion = requireText(input.policyVersion, "policyVersion");
  const expectedContentSha256 = requireText(input.expectedContentSha256, "expectedContentSha256");
  await reviewRecord(
    db,
    POLICIES,
    policyDocId(policyId, policyVersion),
    input.reviewer,
    input.decision,
    "policy_review",
    options.target,
    operator,
    expectedContentSha256,
    (current) => assertPolicyIdentity(current, policyId, policyVersion),
  );
}

function reviewApproved(record) {
  return (
    record.reviewStatus === "approved" &&
    typeof record.reviewer === "string" &&
    record.reviewer.trim() !== "" &&
    isTimestamp(record.reviewedAt)
  );
}

async function publishReviewedDraft(db, collectionName, id, actor, action, missingMessage, unapprovedMessage, validate, operator) {
  const target = auditTarget(collectionName, id);
  const docPath = `${collectionPath(collectionName)}/${id}`;
  try {
    const current = await readDoc(db, docPath);
    if (current === null) throw new Error(missingMessage);
    if (!reviewApproved(current)) throw new Error(unapprovedMessage);
  } catch (error) {
    await reject(db, action, actor, target, error, operator);
  }
  const publishedAt = nowIso();
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(db.doc(docPath));
      if (!snap.exists) throw new Error(missingMessage);
      const current = snap.data();
      if (current.status !== "draft") throw new Error("status must be draft");
      if (!reviewApproved(current)) throw new Error(unapprovedMessage);
      assertReviewedContent(current);
      validate?.(current);
      tx.update(db.doc(docPath), { status: "published", publishedAt });
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action,
        actor,
        target,
        at: publishedAt,
        result: "ok",
        ...operatorField(operator),
      });
    });
  } catch (error) {
    await reject(db, action, actor, target, error, operator);
  }
}

export async function publishKnowledgeArticle(db, input, options = {}) {
  const operator = operatorForWrite(db, options, false, "article-publish");
  const actor = requireText(input.actor, "actor");
  const articleId = requireText(input.articleId, "articleId");
  await publishReviewedDraft(
    db,
    KNOWLEDGE_ARTICLES,
    articleId,
    actor,
    "article_publish",
    "article does not exist",
    "article is not approved",
    undefined,
    operator,
  );
}

export async function publishSafetyPolicy(db, input, options = {}) {
  const operator = operatorForWrite(db, options, false, "policy-publish");
  const actor = requireText(input.actor, "actor");
  const policyId = requireText(input.policyId, "policyId");
  const policyVersion = requireText(input.policyVersion, "policyVersion");
  await publishReviewedDraft(
    db,
    POLICIES,
    policyDocId(policyId, policyVersion),
    actor,
    "policy_publish",
    "policy does not exist",
    "policy is not approved",
    (current) => {
      assertPolicyIdentity(current, policyId, policyVersion);
      // parseSafetyPolicy requires status published, and this transaction has not written it yet.
      const parsed = parseSafetyPolicy({ ...current, status: "published" });
      if (!parsed.ok) throw new Error("safety policy is invalid");
    },
    operator,
  );
}

function linkApproved(link) {
  return (
    link.reviewStatus === "approved" &&
    typeof link.reviewer === "string" &&
    link.reviewer.trim() !== "" &&
    isTimestamp(link.reviewedAt)
  );
}

function catalogRefOf(link) {
  const ref = link.catalogRef;
  if (
    ref === null ||
    typeof ref !== "object" ||
    typeof ref.kind !== "string" ||
    typeof ref.id !== "string" ||
    typeof ref.contentVersion !== "string"
  ) {
    throw new Error("catalogRef must contain kind, id, and contentVersion");
  }
  return { kind: ref.kind, id: ref.id, contentVersion: ref.contentVersion };
}

export async function publishCatalogLink(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const actor = requireText(input.actor, "actor");
  const academyItemId = requireText(input.academyItemId, "academyItemId");
  const target = auditTarget(LINKS, academyItemId);
  let catalogRef;
  try {
    const link = await readDoc(db, `${collectionPath(LINKS)}/${academyItemId}`);
    if (link === null) throw new Error("link does not exist");
    if (!linkApproved(link)) throw new Error("link is not approved");
    catalogRef = catalogRefOf(link);
    const parent = await readDoc(db, objectPath(catalogRef.id));
    if (parent === null) throw new Error("target does not exist");
    if (parent.status !== "published" || parent.publishedVersion !== catalogRef.contentVersion) {
      throw new Error("target is not published at the linked version");
    }
  } catch (error) {
    await reject(db, "link_publish", actor, target, error, options.operator);
  }
  const publishedAt = nowIso();
  try {
    await db.runTransaction(async (tx) => {
      const linkSnap = await tx.get(db.doc(`${collectionPath(LINKS)}/${academyItemId}`));
      const parentSnap = await tx.get(db.doc(objectPath(catalogRef.id)));
      if (!linkSnap.exists || !parentSnap.exists) throw new Error("link or target disappeared");
      const link = linkSnap.data();
      const parent = parentSnap.data();
      if (!linkApproved(link)) throw new Error("link is not approved");
      assertReviewedContent(link);
      const freshRef = catalogRefOf(link);
      if (parent.status !== "published" || parent.publishedVersion !== freshRef.contentVersion) {
        throw new Error("target is not published at the linked version");
      }
      tx.set(db.doc(`${collectionPath(PUBLIC_LINKS)}/${academyItemId}`), { catalogRef: freshRef });
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action: "link_publish",
        actor,
        target,
        at: publishedAt,
        result: "ok",
        ...operatorField(options.operator),
      });
    });
  } catch (error) {
    await reject(db, "link_publish", actor, target, error, options.operator);
  }
}

export async function withdrawCatalogLink(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const actor = requireText(input.actor, "actor");
  const academyItemId = requireText(input.academyItemId, "academyItemId");
  const target = auditTarget(PUBLIC_LINKS, academyItemId);
  const projectionPath = `${collectionPath(PUBLIC_LINKS)}/${academyItemId}`;
  const projection = await readDoc(db, projectionPath);
  if (projection === null) {
    await reject(db, "link_withdraw", actor, target, new Error("projection does not exist"));
  }
  const withdrawnAt = nowIso();
  try {
    await db.runTransaction(async (tx) => {
    const snap = await tx.get(db.doc(projectionPath));
    if (!snap.exists) throw new Error("projection does not exist");
    tx.delete(db.doc(projectionPath));
    tx.set(db.collection(collectionPath(AUDIT)).doc(), {
      action: "link_withdraw",
      actor,
      target,
      at: withdrawnAt,
      result: "ok",
    });
  });
  } catch (error) {
    await reject(db, "link_withdraw", actor, target, error);
  }
}

function pointerPath(policyId) {
  return `${collectionPath(POINTERS)}/${policyId}`;
}

function pointerTarget(policyId) {
  return auditTarget(POINTERS, policyId);
}

function requireOperator(options) {
  return requireText(options.operator, "operator");
}

// Not exported. A caller cannot mint this brand, and copying the object drops it.
const PRODUCTION_CONTEXT = Symbol("skatingx.policyOpsExecutionContext");

function issueProductionExecutionContext(operator, command) {
  const context = {};
  Object.defineProperty(context, "operator", {
    value: operator,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(context, "command", {
    value: command,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(context, PRODUCTION_CONTEXT, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return context;
}

function productionOperator(context) {
  if (
    !context ||
    context[PRODUCTION_CONTEXT] !== true ||
    typeof context.operator !== "string" ||
    context.operator.trim() === "" ||
    typeof context.command !== "string" ||
    context.command.trim() === "" ||
    !PRODUCTION_COMMANDS.has(context.command)
  ) {
    throw new Error("refusing to run: production execution context is required");
  }
  return context.operator.trim();
}

// Production ignores options.operator. The gate-issued context is the only operator,
// and it can be used only for the command it was issued for.
function operatorForWrite(db, options, required, expectedCommand) {
  if (options.target === "production") {
    const operator = productionOperator(options.executionContext);
    const issued = options.executionContext.command;
    if (issued !== expectedCommand) {
      throw new Error(
        `refusing to run: production execution context was issued for command "${issued}" but command "${expectedCommand}" was requested`,
      );
    }
    assertFlowProject(db, "production");
    return operator;
  }
  assertFlowProject(db, options.target);
  return required ? requireOperator(options) : options.operator;
}

function requireInteger(value, label) {
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new Error(`${label} must be an integer`);
}

function storedActive(pointer) {
  if (!pointer) return undefined;
  const active = pointer.activePolicyVersion;
  if (active === null || typeof active === "string") return active;
  throw new Error("pointer activePolicyVersion is invalid");
}

async function assertPolicyTarget(tx, db, policyId, policyVersion) {
  const snap = await tx.get(db.doc(`${collectionPath(POLICIES)}/${policyDocId(policyId, policyVersion)}`));
  if (!snap.exists) throw new Error("policy does not exist");
  const data = snap.data();
  if (!data) throw new Error("policy does not exist");
  if (typeof data.policyId !== "string" || data.policyId !== policyId) {
    throw new Error("policyId does not match the policy document");
  }
  if (typeof data.policyVersion !== "string" || data.policyVersion !== policyVersion) {
    throw new Error("policyVersion does not match the policy document");
  }
  if (data.status !== "published") throw new Error("status must be published");
  if (data.reviewStatus !== "approved") throw new Error("reviewStatus must be approved");
  const parsed = parseSafetyPolicy({ ...data, status: "published" });
  if (!parsed.ok) throw new Error("safety policy is invalid");
  assertReviewedContent(data);
  return data;
}

function pointerRecord(policyId, activePolicyVersion, previousPolicyVersion, revision, operator, reason) {
  return {
    policyId,
    activePolicyVersion,
    previousPolicyVersion,
    revision,
    updatedBy: operator,
    updatedAt: nowIso(),
    reason,
  };
}

function bumpedRevision(pointer) {
  if (typeof pointer.revision !== "number" || !Number.isInteger(pointer.revision)) {
    throw new Error("pointer revision is invalid");
  }
  return pointer.revision + 1;
}

function writeOkAudit(tx, db, action, operator, policyId, detail, changed) {
  tx.set(db.collection(collectionPath(AUDIT)).doc(), {
    action,
    actor: operator,
    target: pointerTarget(policyId),
    at: nowIso(),
    detail,
    result: "ok",
    changed,
    ...operatorField(operator),
  });
}

/**
 * Enable, disable, and rollback share this failure path: the transaction has
 * already rolled back, so the rejected audit is a separate write.
 */
async function rejectPointer(db, action, operator, policyId, error) {
  if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
  await reject(db, action, operator, pointerTarget(policyId), error, operator);
}

export async function enablePolicyPointer(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "policy-enable");
  const policyId = requireText(input.policyId, "policyId");
  const policyVersion = requireText(input.policyVersion, "policyVersion");
  const reason = requireText(input.reason, "reason");
  try {
    await db.runTransaction(async (tx) => {
      const ref = db.doc(pointerPath(policyId));
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.data() : null;
      await assertPolicyTarget(tx, db, policyId, policyVersion);
      if (current && current.activePolicyVersion === policyVersion) {
        writeOkAudit(
          tx,
          db,
          "policy_enable",
          operator,
          policyId,
          `already enabled at version ${policyVersion}, no change`,
          false,
        );
        return;
      }
      const previousPolicyVersion = current ? storedActive(current) ?? null : null;
      const revision = current ? bumpedRevision(current) : 1;
      tx.set(ref, pointerRecord(policyId, policyVersion, previousPolicyVersion, revision, operator, reason));
      writeOkAudit(tx, db, "policy_enable", operator, policyId, reason, true);
    });
  } catch (error) {
    await rejectPointer(db, "policy_enable", operator, policyId, error);
  }
}

export async function disablePolicyPointer(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "policy-disable");
  const policyId = requireText(input.policyId, "policyId");
  const reason = requireText(input.reason, "reason");
  try {
    await db.runTransaction(async (tx) => {
      const ref = db.doc(pointerPath(policyId));
      const snap = await tx.get(ref);
      if (!snap.exists) throw new Error("pointer does not exist");
      const current = snap.data();
      if (!current) throw new Error("pointer does not exist");
      if (current.activePolicyVersion === null) {
        writeOkAudit(tx, db, "policy_disable", operator, policyId, "already disabled, no change", false);
        return;
      }
      const previousPolicyVersion = storedActive(current);
      if (typeof previousPolicyVersion !== "string" || previousPolicyVersion.trim() === "") {
        throw new Error("pointer activePolicyVersion is invalid");
      }
      tx.set(ref, pointerRecord(
        policyId,
        null,
        previousPolicyVersion,
        bumpedRevision(current),
        operator,
        reason,
      ));
      writeOkAudit(tx, db, "policy_disable", operator, policyId, reason, true);
    });
  } catch (error) {
    await rejectPointer(db, "policy_disable", operator, policyId, error);
  }
}

export async function rollbackPolicyPointer(db, input, options = {}) {
  const operator = operatorForWrite(db, options, true, "policy-rollback");
  const policyId = requireText(input.policyId, "policyId");
  const reason = requireText(input.reason, "reason");
  const expectedRevision = requireInteger(input.expectedRevision, "expectedRevision");
  try {
    await db.runTransaction(async (tx) => {
      const ref = db.doc(pointerPath(policyId));
      const snap = await tx.get(ref);
      if (!snap.exists) throw new Error("pointer does not exist");
      const current = snap.data();
      if (!current) throw new Error("pointer does not exist");
      if (current.revision !== expectedRevision) {
        throw new Error(
          `pointer revision mismatch: expected ${expectedRevision}, found ${current.revision} — re-read the pointer and retry`,
        );
      }
      const active = storedActive(current);
      if (active === null || active === undefined || active.trim() === "") {
        throw new Error("pointer is disabled; enable an explicit version");
      }
      const previous = current.previousPolicyVersion;
      if (typeof previous !== "string" || previous.trim() === "") {
        throw new Error("previousPolicyVersion is not set");
      }
      await assertPolicyTarget(tx, db, policyId, previous);
      tx.set(ref, pointerRecord(policyId, previous, active, bumpedRevision(current), operator, reason));
      writeOkAudit(tx, db, "policy_rollback", operator, policyId, reason, true);
    });
  } catch (error) {
    await rejectPointer(db, "policy_rollback", operator, policyId, error);
  }
}

const PINNED_POLICY_CONTENT_SHA256 = {
  "youth-conditional-v1--v1": "3a80313cd55a4a5e2f386077d00397cfbb89f65fa49dd68fd81e22c96097797f",
};
const POLICY_CONTENT_FORBIDDEN_KEYS = ["reviewer", "reviewedAt", "reviewedContentSha256", "publishedAt"];

function pinnedPolicyPath(policyId, policyVersion) {
  return path.join(here, "policies", `${policyDocId(policyId, policyVersion)}.json`);
}

function readPinnedPolicyContent(policyId, policyVersion) {
  const docId = policyDocId(policyId, policyVersion);
  if (!Object.prototype.hasOwnProperty.call(PINNED_POLICY_CONTENT_SHA256, docId)) {
    throw new Error("no pinned content for this policy version");
  }
  const file = pinnedPolicyPath(policyId, policyVersion);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error("policy content file is missing");
  }
  let content;
  try {
    content = JSON.parse(raw);
  } catch {
    throw new Error("policy content file is not valid JSON");
  }
  if (content === null || typeof content !== "object" || Array.isArray(content)) {
    throw new Error("policy content file is not valid JSON");
  }
  if (content.policyId !== policyId) throw new Error("policy content does not match policyId");
  if (content.policyVersion !== policyVersion) throw new Error("policy content does not match policyVersion");
  if (content.status !== "draft") throw new Error("policy content status must be draft");
  if (content.reviewStatus !== "pending") throw new Error("policy content reviewStatus must be pending");
  for (const key of POLICY_CONTENT_FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(content, key)) {
      throw new Error("policy content must not include review metadata");
    }
  }
  if (contentHash(content) !== PINNED_POLICY_CONTENT_SHA256[docId]) {
    throw new Error("policy content hash does not match the pinned digest");
  }
  return content;
}

export async function createSafetyPolicy(db, input, options = {}) {
  const operator = operatorForWrite(db, options, false, "policy-create");
  const policyId = requireText(input.policyId, "policyId");
  const policyVersion = requireText(input.policyVersion, "policyVersion");
  const actor = requireText(input.actor, "actor");
  const docId = policyDocId(policyId, policyVersion);
  const target = auditTarget(POLICIES, docId);
  try {
    const content = readPinnedPolicyContent(policyId, policyVersion);
    const docRef = db.doc(`${collectionPath(POLICIES)}/${docId}`);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (snap.exists) throw new Error("policy already exists");
      const at = nowIso();
      tx.set(docRef, content);
      tx.set(db.collection(collectionPath(AUDIT)).doc(), {
        action: "policy_create",
        actor,
        target,
        at,
        result: "ok",
        ...operatorField(operator),
      });
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("refusing to run")) throw error;
    await reject(db, "policy_create", actor, target, error, operator);
  }
}

const FLOW_COMMANDS = new Set([
  "review",
  "publish",
  "edit",
  "withdraw",
  "revoke",
  "link-review",
  "link-publish",
  "link-withdraw",
  "article-review",
  "article-publish",
  "policy-review",
  "policy-create",
  "policy-digest",
  "policy-publish",
  "policy-enable",
  "policy-disable",
  "policy-rollback",
  "policy-status",
]);
const PRODUCTION_COMMANDS = new Set([
  "review",
  "publish",
  "edit",
  "article-review",
  "article-publish",
  "policy-review",
  "policy-create",
  "policy-publish",
  "policy-enable",
  "policy-disable",
  "policy-rollback",
  "policy-status",
]);
const FLOW_ARG_KEYS = new Set([
  "target",
  "project",
  "confirm",
  "objectId",
  "contentVersion",
  "reviewer",
  "decision",
  "notes",
  "actor",
  "academyItemId",
  "articleId",
  "policyId",
  "policyVersion",
  "reason",
  "expectedRevision",
  "expectedContentSha256",
  "file",
]);
const FLOW_USAGE = `usage: ${[...FLOW_COMMANDS].join(" | ")}`;

export function assertProductionCommand(command) {
  if (!PRODUCTION_COMMANDS.has(command)) {
    throw new Error(`command ${command} is not allowed with --target production`);
  }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--yes") throw new Error("refusing to run: --yes is not a confirmation");
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${token}`);
    const key = token.slice(2);
    if (!FLOW_ARG_KEYS.has(key)) throw new Error(`unknown argument --${key}`);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    args[key] = value;
    index += 1;
  }
  return { command, args };
}

function flowInput(args) {
  const input = { ...args };
  delete input.target;
  delete input.project;
  delete input.confirm;
  return input;
}

async function inputWithExpectedDigest(db, collectionName, id, input) {
  const current = await readDoc(db, `${collectionPath(collectionName)}/${id}`);
  if (current === null) throw new Error("document does not exist");
  return { ...input, expectedContentSha256: contentHash(current) };
}

function withEmulatorOperator(options) {
  if (options?.target === "production") return options ?? {};
  if (typeof options?.operator === "string" && options.operator.trim() !== "") return options;
  return { ...(options ?? {}), operator: "emulator" };
}

async function dispatchFlow(db, command, input, options) {
  if (command === "review") {
    requireText(input.objectId, "objectId");
    requireText(input.contentVersion, "contentVersion");
    requireText(input.expectedContentSha256, "expectedContentSha256");
    return reviewCatalogVersion(db, input, withEmulatorOperator(options));
  }
  if (command === "publish") return publishCatalogVersionFlow(db, input, withEmulatorOperator(options));
  if (command === "edit") {
    const file = requireText(input.file, "file");
    let content;
    try {
      content = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("edit content file is not valid JSON", { cause: error });
      throw error;
    }
    return editCatalogVersion(db, { ...input, content }, withEmulatorOperator(options));
  }
  if (command === "withdraw") return withdrawCatalogVersion(db, input, options);
  if (command === "revoke") return revokeCatalogApprovalFlow(db, input, options);
  if (command === "link-review") {
    const academyItemId = requireText(input.academyItemId, "academyItemId");
    return reviewCatalogLink(db, await inputWithExpectedDigest(db, LINKS, academyItemId, input), options);
  }
  if (command === "link-publish") return publishCatalogLink(db, input, options);
  if (command === "link-withdraw") return withdrawCatalogLink(db, input, options);
  if (command === "article-review") {
    const articleId = requireText(input.articleId, "articleId");
    return reviewKnowledgeArticle(db, await inputWithExpectedDigest(db, KNOWLEDGE_ARTICLES, articleId, input), options);
  }
  if (command === "article-publish") return publishKnowledgeArticle(db, input, options);
  if (command === "policy-create") {
    const policyId = requireText(input.policyId, "policyId");
    const policyVersion = requireText(input.policyVersion, "policyVersion");
    requireText(input.actor, "actor");
    readPinnedPolicyContent(policyId, policyVersion);
    return createSafetyPolicy(db, input, options);
  }
  if (command === "policy-review") {
    requireText(input.policyId, "policyId");
    requireText(input.policyVersion, "policyVersion");
    requireText(input.expectedContentSha256, "expectedContentSha256");
    return reviewSafetyPolicy(db, input, options);
  }
  if (command === "policy-publish") return publishSafetyPolicy(db, input, options);
  if (command === "policy-enable") return enablePolicyPointer(db, input, options);
  if (command === "policy-disable") return disablePolicyPointer(db, input, options);
  if (command === "policy-rollback") return rollbackPolicyPointer(db, input, options);
  if (command === "policy-status") return showPolicyPointer(db, input, options);
  throw new Error(FLOW_USAGE);
}

export async function openProductionFlowDb(command, project, confirm, readLine = readPolicyOpsConfirmation, dependencies = {}) {
  const allowedEmails = allowedProductionServiceAccounts(command);
  assertExecutionTarget({
    target: "production",
    projectId: project,
    confirm,
    emulatorHost: process.env.FIRESTORE_EMULATOR_HOST,
    databaseId: EXPECTED_DATABASE_ID,
    execute: true,
  });
  const adcFile = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ?? "";
  if (adcFile === "") throw new Error("refusing to run: GOOGLE_APPLICATION_CREDENTIALS is not set");
  // run-import.mjs registers a module loader as soon as it is imported.
  const runtime = await import("./run-import.mjs");
  const bindVerifiedAdc = dependencies.bindVerifiedAdc ?? runtime.bindVerifiedAdc;
  const openProductionFirestore = dependencies.openProductionFirestore ?? runtime.openProductionFirestore;
  const productionFirestore = dependencies.productionFirestore ?? runtime.productionFirestore;
  const identity = identityFromAdcPayload(bindVerifiedAdc(adcFile));
  assertServiceAccountIdentity({
    credential: identity,
    projectId: PRODUCTION_PROJECT_ID,
    allowedEmails,
  });
  await confirmPolicyOpsProject(PRODUCTION_PROJECT_ID, readLine);
  const db = await productionFirestore(await openProductionFirestore(adcFile));
  const executionContext = issueProductionExecutionContext(identity.clientEmail, command);
  return { db, operator: identity.clientEmail, executionContext };
}

async function main() {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (!FLOW_COMMANDS.has(command)) throw new Error(FLOW_USAGE);
  if (command === "policy-digest") {
    if (args.target === "production") {
      throw new Error("refusing to run: policy-digest does not run against production");
    }
    const file = requireText(args.file, "file");
    let content;
    try {
      content = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error("policy content file is not valid JSON");
    }
    console.log(contentHash(content));
    return;
  }
  const flowTarget = args.target ?? "emulator";
  if (flowTarget !== "emulator" && flowTarget !== "production") {
    throw new Error("--target emulator|production is required");
  }
  const input = flowInput(args);
  if (flowTarget === "production") {
    assertProductionCommand(command);
    const { db, executionContext } = await openProductionFlowDb(command, args.project, args.confirm);
    await dispatchFlow(db, command, input, { target: "production", executionContext });
    return;
  }
  const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
  assertCatalogProject(projectId);
  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  await dispatchFlow(db, command, input);
}

const SAFETY_READ_TIMEOUT_MS = 5000;

function failedSafetyRead() {
  return { decision: "review_required", reasonCodes: ["POLICY_MISSING"], policyVersion: null };
}

async function readWithin(read, timeoutMs) {
  let timer;
  const pending = Promise.resolve()
    .then(read)
    .then(
      (value) => ({ ok: true, value }),
      () => ({ ok: false }),
    );
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readPolicyDocument(db, policyId, policyVersion) {
  const snap = await db.doc(`${collectionPath(POLICIES)}/${policyDocId(policyId, policyVersion)}`).get();
  if (!snap.exists) return null;
  const data = snap.data();
  if (!data) return null;
  if (typeof data.policyId !== "string" || data.policyId !== policyId) return null;
  if (typeof data.policyVersion !== "string" || data.policyVersion !== policyVersion) return null;
  return data;
}

/**
 * Emulator-only safety read. The caller supplies the Firestore client already
 * pointed at the emulator, or a readPolicy function in tests. A thrown read,
 * a timeout, and an empty result all evaluate as review_required.
 * This does not use a production service account.
 */
export async function assessEmulatorSafety(db, request, options = {}) {
  assertDemoProject(db);
  const policyId = requireText(request.policyId, "policyId");
  const policyVersion = requireText(request.policyVersion, "policyVersion");
  const readPolicy = options.readPolicy ?? (() => readPolicyDocument(db, policyId, policyVersion));
  const read = await readWithin(() => readPolicy({ policyId, policyVersion }), options.timeoutMs ?? SAFETY_READ_TIMEOUT_MS);
  if (!read.ok || read.value == null) return failedSafetyRead();
  return evaluateSafety(request, read.value);
}

export async function readPolicyPointer(db, policyId) {
  const id = requireText(policyId, "policyId");
  const snap = await db.doc(pointerPath(id)).get();
  if (!snap.exists) return null;
  return snap.data() ?? null;
}

function pointerStatusView(data) {
  return {
    policyId: data.policyId ?? null,
    activePolicyVersion: data.activePolicyVersion ?? null,
    previousPolicyVersion: data.previousPolicyVersion ?? null,
    revision: data.revision ?? null,
    updatedBy: data.updatedBy ?? null,
    updatedAt: data.updatedAt ?? null,
    reason: data.reason ?? null,
  };
}

/** Read-only. Prints the pointer JSON and writes neither the pointer nor an audit. */
export async function showPolicyPointer(db, input, options = {}) {
  assertFlowProject(db, options.target);
  const policyId = requireText(input.policyId, "policyId");
  const pointer = await readPolicyPointer(db, policyId);
  const view = pointer ? pointerStatusView(pointer) : null;
  console.log(JSON.stringify(view));
  return view;
}

function pointerAlert(decision, reasonCodes, policyVersion, pointerState, alertEvents) {
  return { decision, reasonCodes, policyVersion, pointerState, alertEvents };
}

function disabledPointer() {
  return pointerAlert("review_required", ["POLICY_MISSING"], null, "disabled", []);
}

function pointerReadError() {
  return pointerAlert("review_required", ["POLICY_MISSING"], null, "error", ["M-E1"]);
}

function textField(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * A missing pointer is not enabled. A stored pointer is classified only after
 * its fields are valid, so a broken document is never a normal disable.
 */
function classifyPointer(pointer, policyId) {
  if (pointer === null || pointer === undefined) return { kind: "disabled" };
  const active = pointer.activePolicyVersion;
  const previous = pointer.previousPolicyVersion;
  const activeOk = active === null || active === "" || textField(active);
  const previousOk = previous === null || typeof previous === "string";
  const broken = !textField(pointer.policyId)
    || pointer.policyId !== policyId
    || !activeOk
    || !previousOk
    || typeof pointer.revision !== "number"
    || !Number.isInteger(pointer.revision)
    || !textField(pointer.updatedBy)
    || !textField(pointer.updatedAt)
    || !textField(pointer.reason);
  if (broken) return { kind: "error" };
  if (active === null || active === "") return { kind: "disabled" };
  return { kind: "enabled", version: active };
}

function policyMatchesRequest(policy, policyId, policyVersion) {
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return false;
  return typeof policy.policyId === "string"
    && policy.policyId === policyId
    && typeof policy.policyVersion === "string"
    && policy.policyVersion === policyVersion;
}

/**
 * Emulator pointer read. Production evaluation is a P4 consumer and is not
 * implemented here.
 *
 * P4 must use only the result for the current pointer. After a disable or a
 * failed read, do not reuse an old cache and do not switch to
 * previousPolicyVersion. A cache, if any, is keyed by revision: a new
 * revision invalidates it, and a disable clears it.
 */
export async function assessPointerSafety(db, request, options = {}) {
  assertDemoProject(db);
  const policyId = requireText(request.policyId, "policyId");
  const timeoutMs = options.timeoutMs ?? SAFETY_READ_TIMEOUT_MS;
  const readPointer = options.readPointer ?? (() => readPolicyPointer(db, policyId));
  const read = await readWithin(async () => {
    const pointer = await readPointer({ policyId });
    const classified = classifyPointer(pointer, policyId);
    if (classified.kind !== "enabled") return classified;
    const readPolicy = options.readPolicy
      ?? (() => readPolicyDocument(db, policyId, classified.version));
    const policy = await readPolicy({ policyId, policyVersion: classified.version });
    return { kind: "policy", version: classified.version, policy };
  }, timeoutMs);
  if (!read.ok) return pointerReadError();
  if (read.value.kind === "disabled") return disabledPointer();
  if (read.value.kind === "error") return pointerReadError();
  if (read.value.policy == null) return pointerReadError();
  if (!policyMatchesRequest(read.value.policy, policyId, read.value.version)) return pointerReadError();
  const parsed = parseSafetyPolicy(read.value.policy);
  if (!parsed.ok) {
    return pointerAlert("review_required", ["POLICY_INVALID"], read.value.version, "error", ["M-E2"]);
  }
  const evaluation = evaluateSafety(request, read.value.policy);
  const conditional = (CONDITIONAL_SAFETY_OBJECT_IDS).includes(request.objectId);
  const released = evaluation.decision === "allow" || evaluation.decision === "allow_with_supervision";
  const alertEvents = conditional && released ? ["M-E3"] : [];
  return pointerAlert(evaluation.decision, evaluation.reasonCodes, evaluation.policyVersion, "enabled", alertEvents);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
