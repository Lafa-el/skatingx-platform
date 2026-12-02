import { getApps, initializeApp } from "firebase-admin/app";
import { type Firestore, getFirestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { contentChecksumPayload } from "@skatingx/training-catalog";
import { computeCatalogChecksum } from "../../packages/training-catalog/src/checksum";
import {
  ALLOWED_EDIT_PRODUCTION_SERVICE_ACCOUNTS,
  ALLOWED_POLICY_PRODUCTION_SERVICE_ACCOUNTS,
  ALLOWED_PRODUCTION_SERVICE_ACCOUNTS,
  allowedProductionServiceAccounts,
} from "../../scripts/catalog/import-guard.mjs";
import {
  contentHash,
  editCatalogVersion,
  editRecordId,
  importAuditId,
  INITIAL_IMPORT_RUN_ID,
  openProductionFlowDb,
  publishCatalogVersionFlow,
  reviewCatalogVersion,
} from "../../scripts/catalog/trusted-flow.mjs";

const PROD_PROJECT = "skatingx-prod";
const ROOT = "artifacts/skatingx-production";
const OBJECTS = `${ROOT}/trainingCatalogObjects`;
const AUDIT = `${ROOT}/trainingCatalogAuditLogs`;
const POLICY_OPERATOR = "catalog-policy-operator@skatingx-prod.iam.gserviceaccount.com";
const EDIT_OPERATOR = "catalog-edit-operator@skatingx-prod.iam.gserviceaccount.com";
const SOURCE = {
  type: "authorized_user",
  client_id: "synthetic-client",
  client_secret: "synthetic-secret",
  refresh_token: "synthetic-refresh",
};

function impersonationUrl(email: string): string {
  return `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${email}:generateAccessToken`;
}

function openFirestore(name: string, projectId: string): Firestore {
  const existing = getApps().find((app) => app.name === name);
  const app = existing ?? initializeApp({ projectId }, name);
  return getFirestore(app);
}

function content(duration: string) {
  return {
    localeContent: { zh: { name: "Identity block" }, en: { name: "Identity block" } },
    taxonomy: { objectiveIds: ["OBJ16"] },
    refs: [] as Array<{ id: string; contentVersion: string }>,
    legacyAttributes: { duration, environment: "LAND" },
    schemaVersion: 1,
  };
}

describe("production catalog commands use separate service accounts", () => {
  let db: Firestore;
  const id = "BL-IDENTITY";

  beforeAll(() => {
    expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy();
    db = openFirestore("catalog-command-identity", PROD_PROJECT);
    expect(ALLOWED_PRODUCTION_SERVICE_ACCOUNTS).toEqual([
      "catalog-importer@skatingx-prod.iam.gserviceaccount.com",
    ]);
    expect(ALLOWED_POLICY_PRODUCTION_SERVICE_ACCOUNTS).toEqual([POLICY_OPERATOR]);
    expect(ALLOWED_EDIT_PRODUCTION_SERVICE_ACCOUNTS).toEqual([EDIT_OPERATOR]);
  });

  beforeEach(async () => {
    const built = content("20–40 min");
    const checksum = computeCatalogChecksum(contentChecksumPayload(built));
    const batch = db.batch();
    batch.set(db.doc(`${OBJECTS}/${id}`), {
      id,
      kind: "block",
      sportId: "short_track",
      ...built,
      contentVersion: "v1",
      status: "draft",
      reviewStatus: "pending",
      checksum,
      createdAt: "2026-11-15T00:00:00.000Z",
      updatedAt: "2026-11-15T00:00:00.000Z",
    });
    batch.set(db.doc(`${OBJECTS}/${id}/versions/v1`), {
      ...built,
      contentVersion: "v1",
      status: "draft",
      reviewStatus: "pending",
      checksum,
    });
    batch.set(db.doc(`${AUDIT}/${importAuditId(id)}`), {
      action: "import",
      actor: "catalog-import",
      operator: "catalog-import",
      target: { collection: "trainingCatalogObjects", id, contentVersion: "v1" },
      at: "2026-11-15T00:00:00.000Z",
      runId: INITIAL_IMPORT_RUN_ID,
      checksum,
      result: "ok",
    });
    batch.delete(db.doc(`${OBJECTS}/${id}/versions/v2`));
    batch.delete(db.doc(`${AUDIT}/${editRecordId(id, "v2")}`));
    await batch.commit();
    const logs = await db.collection(AUDIT).where("target.id", "==", id).get();
    const cleanup = db.batch();
    for (const item of logs.docs) {
      if (item.id !== importAuditId(id)) cleanup.delete(item.ref);
    }
    await cleanup.commit();
  });

  afterAll(async () => {
    if (!db) return;
    const logs = await db.collection(AUDIT).where("target.id", "==", id).get();
    const batch = db.batch();
    batch.delete(db.doc(`${OBJECTS}/${id}`));
    batch.delete(db.doc(`${OBJECTS}/${id}/versions/v1`));
    batch.delete(db.doc(`${OBJECTS}/${id}/versions/v2`));
    batch.delete(db.doc(`${AUDIT}/${importAuditId(id)}`));
    batch.delete(db.doc(`${AUDIT}/${editRecordId(id, "v2")}`));
    for (const item of logs.docs) batch.delete(item.ref);
    await batch.commit();
  });

  async function unchanged(): Promise<void> {
    const parent = (await db.doc(`${OBJECTS}/${id}`).get()).data();
    expect(parent?.contentVersion).toBe("v1");
    expect(parent?.status).toBe("draft");
    expect((await db.doc(`${OBJECTS}/${id}/versions/v2`).get()).exists).toBe(false);
    const logs = await db.collection(AUDIT).where("target.id", "==", id).get();
    expect(logs.docs.map((item) => item.data().action).sort()).toEqual(["import"]);
  }

  async function expectRejected(command: string, email: string): Promise<void> {
    const savedHost = process.env.FIRESTORE_EMULATOR_HOST;
    const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/catalog-command-identity.json";
    let opened = false;
    try {
      await expect(openProductionFlowDb(
        command,
        PROD_PROJECT,
        PROD_PROJECT,
        async () => PROD_PROJECT,
        {
          bindVerifiedAdc: () => ({
            type: "impersonated_service_account",
            delegates: [],
            source_credentials: SOURCE,
            service_account_impersonation_url: impersonationUrl(email),
          }),
          openProductionFirestore: async () => {
            opened = true;
            return { name: "app" };
          },
          productionFirestore: async () => {
            opened = true;
            return db;
          },
        },
      )).rejects.toThrow(/service account is not allowed|not allowed with --target production/);
      expect(opened).toBe(false);
      await unchanged();
    } finally {
      if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
      if (savedHost === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
      else process.env.FIRESTORE_EMULATOR_HOST = savedHost;
    }
  }

  it("rejects D-05 on review, publish, and policy-create without writing", async () => {
    for (const command of ["review", "publish", "policy-create"]) {
      await expectRejected(command, EDIT_OPERATOR);
    }
  });

  it("rejects D-03 on edit without writing", async () => {
    await expectRejected("edit", POLICY_OPERATOR);
  });

  it("lets D-05 edit and D-03 review through the gate on the emulator client", async () => {
    const savedHost = process.env.FIRESTORE_EMULATOR_HOST;
    const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/catalog-command-identity.json";
    try {
      const editGate = await openProductionFlowDb("edit", PROD_PROJECT, PROD_PROJECT, async () => PROD_PROJECT, {
        bindVerifiedAdc: () => ({
          type: "impersonated_service_account",
          delegates: [],
          source_credentials: SOURCE,
          service_account_impersonation_url: impersonationUrl(EDIT_OPERATOR),
        }),
        openProductionFirestore: async () => ({ name: "app" }),
        productionFirestore: async () => db,
      });
      expect(editGate.operator).toBe(EDIT_OPERATOR);
      expect(editGate.executionContext.command).toBe("edit");
      const revised = content("25–45 min");
      const created = await editCatalogVersion(db, {
        objectId: id,
        actor: "catalog-editor",
        content: revised,
      }, { target: "production", executionContext: editGate.executionContext, operator: "attacker@example.com" });
      expect(created).toEqual({ contentVersion: "v2", idempotent: false });
      expect((await db.doc(`${AUDIT}/${editRecordId(id, "v2")}`).get()).data()).toMatchObject({
        action: "edit",
        operator: EDIT_OPERATOR,
      });
      expect((await db.doc(`${OBJECTS}/${id}`).get()).data()?.contentVersion).toBe("v1");

      const version = (await db.doc(`${OBJECTS}/${id}/versions/v1`).get()).data() ?? {};
      const reviewGate = await openProductionFlowDb("review", PROD_PROJECT, PROD_PROJECT, async () => PROD_PROJECT, {
        bindVerifiedAdc: () => ({
          type: "impersonated_service_account",
          delegates: [],
          source_credentials: SOURCE,
          service_account_impersonation_url: impersonationUrl(POLICY_OPERATOR),
        }),
        openProductionFirestore: async () => ({ name: "app" }),
        productionFirestore: async () => db,
      });
      expect(reviewGate.executionContext.command).toBe("review");
      await reviewCatalogVersion(db, {
        objectId: id,
        contentVersion: "v1",
        reviewer: "reviewer-1",
        decision: "approved",
        expectedContentSha256: contentHash(version),
      }, { target: "production", executionContext: reviewGate.executionContext });
      expect((await db.doc(`${OBJECTS}/${id}/versions/v1`).get()).data()?.reviewer).toBe("reviewer-1");

      for (const command of ["publish", "policy-create"]) {
        const gate = await openProductionFlowDb(command, PROD_PROJECT, PROD_PROJECT, async () => PROD_PROJECT, {
          bindVerifiedAdc: () => ({
            type: "impersonated_service_account",
            delegates: [],
            source_credentials: SOURCE,
            service_account_impersonation_url: impersonationUrl(POLICY_OPERATOR),
          }),
          openProductionFirestore: async () => ({ name: "app" }),
          productionFirestore: async () => db,
        });
        expect(gate.operator).toBe(POLICY_OPERATOR);
        expect(allowedProductionServiceAccounts(command)).toBe(ALLOWED_POLICY_PRODUCTION_SERVICE_ACCOUNTS);
      }
    } finally {
      if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
      if (savedHost === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
      else process.env.FIRESTORE_EMULATOR_HOST = savedHost;
    }
  });

  async function issueContext(command: string, email: string) {
    const savedHost = process.env.FIRESTORE_EMULATOR_HOST;
    const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/catalog-command-identity.json";
    try {
      const opened = await openProductionFlowDb(
        command,
        PROD_PROJECT,
        PROD_PROJECT,
        async () => PROD_PROJECT,
        {
          bindVerifiedAdc: () => ({
            type: "impersonated_service_account",
            delegates: [],
            source_credentials: SOURCE,
            service_account_impersonation_url: impersonationUrl(email),
          }),
          openProductionFirestore: async () => ({ name: "app" }),
          productionFirestore: async () => db,
        },
      );
      expect(opened.operator).toBe(email);
      expect(opened.executionContext.command).toBe(command);
      return opened.executionContext;
    } finally {
      if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
      if (savedHost === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
      else process.env.FIRESTORE_EMULATOR_HOST = savedHost;
    }
  }

  it("rejects an edit that reuses a review or policy-create context", async () => {
    for (const command of ["review", "policy-create"]) {
      const executionContext = await issueContext(command, POLICY_OPERATOR);
      await expect(editCatalogVersion(db, {
        objectId: id,
        actor: "catalog-editor",
        content: content("25–45 min"),
      }, { target: "production", executionContext })).rejects.toThrow(
        new RegExp(`issued for command "${command}" but command "edit" was requested`),
      );
      await unchanged();
    }
  });

  it("rejects review and publish that reuse an edit context", async () => {
    const executionContext = await issueContext("edit", EDIT_OPERATOR);
    const version = (await db.doc(`${OBJECTS}/${id}/versions/v1`).get()).data() ?? {};
    await expect(reviewCatalogVersion(db, {
      objectId: id,
      contentVersion: "v1",
      reviewer: "reviewer-1",
      decision: "approved",
      expectedContentSha256: contentHash(version),
    }, { target: "production", executionContext })).rejects.toThrow(
      /issued for command "edit" but command "review" was requested/,
    );
    await expect(publishCatalogVersionFlow(db, {
      objectId: id,
      contentVersion: "v1",
      reviewer: "publisher-1",
    }, { target: "production", executionContext })).rejects.toThrow(
      /issued for command "edit" but command "publish" was requested/,
    );
    await unchanged();
  });

  it("rejects publish that reuses a review context for the same operator", async () => {
    const executionContext = await issueContext("review", POLICY_OPERATOR);
    await expect(publishCatalogVersionFlow(db, {
      objectId: id,
      contentVersion: "v1",
      reviewer: "publisher-1",
    }, { target: "production", executionContext })).rejects.toThrow(
      /issued for command "review" but command "publish" was requested/,
    );
    await unchanged();
  });

  it("refuses editCatalogVersion on production without a gate context and writes nothing", async () => {
    await expect(editCatalogVersion(db, {
      objectId: id,
      actor: "catalog-editor",
      content: content("25–45 min"),
    }, { target: "production" })).rejects.toThrow(/production execution context is required/);
    await unchanged();
  });

  it("rejects an unknown production command before opening a database", async () => {
    for (const command of ["withdraw", "not-a-command"]) {
      const savedHost = process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.FIRESTORE_EMULATOR_HOST;
      let opened = false;
      try {
        await expect(openProductionFlowDb(
          command,
          PROD_PROJECT,
          PROD_PROJECT,
          async () => PROD_PROJECT,
          {
            bindVerifiedAdc: () => {
              opened = true;
              return {};
            },
            openProductionFirestore: async () => {
              opened = true;
              return { name: "app" };
            },
            productionFirestore: async () => {
              opened = true;
              return db;
            },
          },
        )).rejects.toThrow(/not allowed with --target production/);
        expect(opened).toBe(false);
      } finally {
        if (savedHost === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
        else process.env.FIRESTORE_EMULATOR_HOST = savedHost;
      }
    }
    await unchanged();
  });
});
