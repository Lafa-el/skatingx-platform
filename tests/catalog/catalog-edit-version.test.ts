import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getApps, initializeApp } from "firebase-admin/app";
import { type Firestore, getFirestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type CatalogChecksumInput,
  contentChecksumPayload,
  mapInventoryRecordToCatalogContent,
} from "@skatingx/training-catalog";
import type { InventoryRecord } from "../../packages/training-catalog/src/inventory-mapping";
import { computeCatalogChecksum } from "../../packages/training-catalog/src/checksum";
import {
  assertProductionCommand,
  contentHash,
  editCatalogVersion,
  editRecordId,
  importAuditId,
  INITIAL_IMPORT_RUN_ID,
  reviewCatalogVersion,
} from "../../scripts/catalog/trusted-flow.mjs";

const PROJECT_ID = "demo-skatingx-import";
const ROOT = "artifacts/skatingx-production";
const OBJECTS = `${ROOT}/trainingCatalogObjects`;
const AUDIT = `${ROOT}/trainingCatalogAuditLogs`;
const FLOW = { operator: "emulator-operator" };
const ACTOR = "catalog-editor";
const BL_L003_CHECKSUM = "e0cb6c3697403a8422b872307dccbaa8ac5725c9bb1349573f6a8aa971020730";
const BL_L003_CONTENT_HASH = "05285b8d26fd2ca36d915d9f057a7d45e39ca50bfd845cd11b50929ea8acbf19";
const REVISED_DURATION = "25\u201345 min";

function openFirestore(): Firestore {
  const existing = getApps().find((app) => app.name === "catalog-edit-version");
  const app = existing ?? initializeApp({ projectId: PROJECT_ID }, "catalog-edit-version");
  return getFirestore(app);
}

function blockContent(name: string, duration: string) {
  return {
    localeContent: { zh: { name }, en: { name } },
    taxonomy: { objectiveIds: ["OBJ16"] },
    refs: [{ id: "DR-L034", contentVersion: "v1" }],
    legacyAttributes: { duration, environment: "LAND" },
    schemaVersion: 1,
  };
}

function importedDocuments(id: string, content: CatalogChecksumInput) {
  const { schemaVersion, ...body } = content;
  const checksum = computeCatalogChecksum(contentChecksumPayload({ ...body, schemaVersion }));
  return {
    parent: {
      id,
      kind: "block",
      sportId: "short_track",
      ...body,
      schemaVersion,
      contentVersion: "v1",
      status: "draft",
      reviewStatus: "pending",
      checksum,
      createdAt: "2026-11-15T00:00:00.000Z",
      updatedAt: "2026-11-15T00:00:00.000Z",
    },
    version: {
      contentVersion: "v1",
      status: "draft",
      reviewStatus: "pending",
      checksum,
      ...body,
      schemaVersion,
    },
  };
}

function blL003Content() {
  const inventoryPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../docs/skatingx-v2/inventory/workbook-inventory.json",
  );
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8")) as {
    objects: { blocks: InventoryRecord[] };
  };
  const row = inventory.objects.blocks.find((item) => item.id === "BL-L003");
  if (!row) throw new Error("BL-L003 is missing from the workbook inventory");
  const mapped = mapInventoryRecordToCatalogContent("block", row);
  return {
    localeContent: mapped.localeContent,
    taxonomy: mapped.taxonomy,
    refs: mapped.refs,
    legacyAttributes: { ...mapped.legacyAttributes, duration: REVISED_DURATION },
    schemaVersion: 1,
  };
}

describe("catalog edit creates the next version", () => {
  let db: Firestore;
  const ids = ["BL-L003", "BL-EDIT"];

  beforeAll(() => {
    expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy();
    db = openFirestore();
  });

  async function clearIds(): Promise<void> {
    for (const id of ids) {
      const logs = await db.collection(AUDIT).where("target.id", "==", id).get();
      const batch = db.batch();
      batch.delete(db.doc(`${OBJECTS}/${id}`));
      for (const version of ["v1", "v2", "v3"]) {
        batch.delete(db.doc(`${OBJECTS}/${id}/versions/${version}`));
      }
      batch.delete(db.doc(`${AUDIT}/${importAuditId(id)}`));
      for (const version of ["v1", "v2", "v3"]) {
        batch.delete(db.doc(`${AUDIT}/${editRecordId(id, version)}`));
      }
      for (const item of logs.docs) batch.delete(item.ref);
      await batch.commit();
    }
  }

  beforeEach(async () => {
    await clearIds();
  });

  afterAll(async () => {
    if (!db) return;
    await clearIds();
  });

  async function seed(id: string, content: CatalogChecksumInput): Promise<void> {
    const built = importedDocuments(id, content);
    const batch = db.batch();
    batch.set(db.doc(`${OBJECTS}/${id}`), built.parent);
    batch.set(db.doc(`${OBJECTS}/${id}/versions/v1`), built.version);
    batch.set(db.doc(`${AUDIT}/${importAuditId(id)}`), {
      action: "import",
      actor: "catalog-import",
      operator: "catalog-import",
      target: { collection: "trainingCatalogObjects", id, contentVersion: "v1" },
      at: "2026-11-15T00:00:00.000Z",
      runId: INITIAL_IMPORT_RUN_ID,
      checksum: built.version.checksum,
      result: "ok",
    });
    await batch.commit();
  }

  it("writes only the BL-L003 v2 snapshot and its edit audit", async () => {
    const content = blL003Content();
    await seed("BL-L003", { ...content, legacyAttributes: { ...content.legacyAttributes, duration: "20\u201340 min" } });
    const parentBefore = (await db.doc(`${OBJECTS}/BL-L003`).get()).data();
    const v1Before = (await db.doc(`${OBJECTS}/BL-L003/versions/v1`).get()).data();

    const created = await editCatalogVersion(db, { objectId: "BL-L003", actor: ACTOR, content }, FLOW);
    expect(created).toEqual({ contentVersion: "v2", idempotent: false });

    expect((await db.doc(`${OBJECTS}/BL-L003`).get()).data()).toEqual(parentBefore);
    expect((await db.doc(`${OBJECTS}/BL-L003/versions/v1`).get()).data()).toEqual(v1Before);
    const snapshot = (await db.doc(`${OBJECTS}/BL-L003/versions/v2`).get()).data();
    expect(snapshot).toMatchObject({
      contentVersion: "v2",
      status: "draft",
      reviewStatus: "pending",
      supersedesVersion: "v1",
      checksum: BL_L003_CHECKSUM,
      legacyAttributes: expect.objectContaining({ duration: REVISED_DURATION }),
    });
    expect(snapshot).not.toHaveProperty("reviewer");
    expect(snapshot).not.toHaveProperty("reviewedAt");
    expect(computeCatalogChecksum(contentChecksumPayload({
      localeContent: snapshot?.localeContent,
      taxonomy: snapshot?.taxonomy,
      refs: snapshot?.refs,
      legacyAttributes: snapshot?.legacyAttributes,
      schemaVersion: snapshot?.schemaVersion,
      supersedesVersion: snapshot?.supersedesVersion,
    }))).toBe(BL_L003_CHECKSUM);
    expect(contentHash(snapshot ?? {})).toBe(BL_L003_CONTENT_HASH);
    expect((await db.doc(`${AUDIT}/${editRecordId("BL-L003", "v2")}`).get()).data()).toMatchObject({
      action: "edit",
      actor: ACTOR,
      operator: "emulator-operator",
      target: { collection: "trainingCatalogObjects", id: "BL-L003", contentVersion: "v2" },
      checksum: BL_L003_CHECKSUM,
      supersedesAuditId: importAuditId("BL-L003"),
      result: "ok",
    });
    expect((await db.doc(`${OBJECTS}/BL-L003/versions/v3`).get()).exists).toBe(false);
    expect((await db.doc(`${OBJECTS}/DR-L034`).get()).exists).toBe(false);

    const repeated = await editCatalogVersion(db, { objectId: "BL-L003", actor: ACTOR, content }, FLOW);
    expect(repeated).toEqual({ contentVersion: "v2", idempotent: true });
    expect((await db.doc(`${OBJECTS}/BL-L003/versions/v3`).get()).exists).toBe(false);
    const edits = await db.collection(AUDIT).where("target.id", "==", "BL-L003").where("action", "==", "edit").get();
    expect(edits.size).toBe(1);

    const version = (await db.doc(`${OBJECTS}/BL-L003/versions/v2`).get()).data() ?? {};
    await expect(reviewCatalogVersion(db, {
      objectId: "BL-L003",
      contentVersion: "v2",
      reviewer: ACTOR,
      decision: "approved",
      expectedContentSha256: contentHash(version),
    }, FLOW)).rejects.toThrow(/reviewer matches the last editor/);
    expect((await db.doc(`${OBJECTS}/BL-L003/versions/v2`).get()).data()?.reviewStatus).toBe("pending");
    await reviewCatalogVersion(db, {
      objectId: "BL-L003",
      contentVersion: "v2",
      reviewer: "reviewer-1",
      decision: "approved",
      expectedContentSha256: BL_L003_CONTENT_HASH,
    }, FLOW);
    expect((await db.doc(`${OBJECTS}/BL-L003/versions/v2`).get()).data()?.reviewer).toBe("reviewer-1");
    expect((await db.doc(`${OBJECTS}/BL-L003`).get()).data()).toEqual(parentBefore);
  });

  it("rejects review when the edit audit is wrong, missing, or invalid", async () => {
    const content = blockContent("Edited block", "25\u201345 min");
    await seed("BL-EDIT", blockContent("Edited block", "20\u201340 min"));
    await editCatalogVersion(db, { objectId: "BL-EDIT", actor: ACTOR, content }, FLOW);
    const version = (await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data() ?? {};
    const review = {
      objectId: "BL-EDIT",
      contentVersion: "v2",
      reviewer: "reviewer-1",
      decision: "approved" as const,
      expectedContentSha256: contentHash(version),
    };

    await db.doc(`${AUDIT}/${editRecordId("BL-EDIT", "v2")}`).update({ checksum: "0".repeat(64) });
    await expect(reviewCatalogVersion(db, review, FLOW)).rejects.toThrow(/edit audit checksum does not match content/);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data()?.reviewStatus).toBe("pending");

    await db.doc(`${AUDIT}/${editRecordId("BL-EDIT", "v2")}`).update({
      checksum: version.checksum,
      action: "import",
    });
    await expect(reviewCatalogVersion(db, review, FLOW)).rejects.toThrow(/edit audit must not reuse an import action/);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data()?.reviewStatus).toBe("pending");

    await db.doc(`${AUDIT}/${editRecordId("BL-EDIT", "v2")}`).delete();
    await expect(reviewCatalogVersion(db, review, FLOW)).rejects.toThrow(/edit audit does not exist/);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data()?.reviewStatus).toBe("pending");
    expect((await db.doc(`${OBJECTS}/BL-EDIT`).get()).data()?.contentVersion).toBe("v1");
  });

  it("creates v3 from a different edit and leaves the earlier snapshots alone", async () => {
    const first = blockContent("Edited block", "25\u201345 min");
    const second = blockContent("Edited block", "30\u201350 min");
    await seed("BL-EDIT", blockContent("Edited block", "20\u201340 min"));
    await editCatalogVersion(db, { objectId: "BL-EDIT", actor: ACTOR, content: first }, FLOW);
    const parent = (await db.doc(`${OBJECTS}/BL-EDIT`).get()).data();
    const v1 = (await db.doc(`${OBJECTS}/BL-EDIT/versions/v1`).get()).data();
    const v2 = (await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data();
    const created = await editCatalogVersion(db, { objectId: "BL-EDIT", actor: "editor-3", content: second }, FLOW);
    expect(created).toEqual({ contentVersion: "v3", idempotent: false });
    expect((await db.doc(`${OBJECTS}/BL-EDIT`).get()).data()).toEqual(parent);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v1`).get()).data()).toEqual(v1);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).data()).toEqual(v2);
    expect((await db.doc(`${AUDIT}/${editRecordId("BL-EDIT", "v3")}`).get()).data()).toMatchObject({
      action: "edit",
      actor: "editor-3",
      supersedesAuditId: editRecordId("BL-EDIT", "v2"),
      target: { contentVersion: "v3" },
    });
    const v3 = (await db.doc(`${OBJECTS}/BL-EDIT/versions/v3`).get()).data() ?? {};
    await expect(reviewCatalogVersion(db, {
      objectId: "BL-EDIT",
      contentVersion: "v3",
      reviewer: "editor-3",
      decision: "approved",
      expectedContentSha256: contentHash(v3),
    }, FLOW)).rejects.toThrow(/reviewer matches the last editor/);
  });

  it("refuses a production edit with no gate context and writes nothing", async () => {
    await seed("BL-EDIT", blockContent("Edited block", "20\u201340 min"));
    await expect(editCatalogVersion(db, {
      objectId: "BL-EDIT",
      actor: ACTOR,
      content: blockContent("Edited block", "25\u201345 min"),
    }, { target: "production" })).rejects.toThrow(/production execution context is required/);
    expect((await db.doc(`${OBJECTS}/BL-EDIT/versions/v2`).get()).exists).toBe(false);
    const logs = await db.collection(AUDIT).where("target.id", "==", "BL-EDIT").where("action", "==", "edit").get();
    expect(logs.size).toBe(0);
    expect(() => assertProductionCommand("edit")).not.toThrow();
  });
});
