-- MTProto account metadata, cursor and source grant.
-- sessionRef and accessHashRef are opaque pointers. Session bytes and access_hash stay outside SQLite.

CREATE TABLE "TelegramClientAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerUserId" TEXT NOT NULL,
    "telegramUserId" TEXT,
    "usernameSnapshot" TEXT,
    "displayNameSnapshot" TEXT,
    "sessionRef" TEXT NOT NULL,
    "sessionStorage" TEXT NOT NULL DEFAULT 'external',
    "status" TEXT NOT NULL DEFAULT 'pending_authorization',
    "authorizedAt" DATETIME,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TelegramClientAccount_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TelegramClientAccount_telegramUserId_key" ON "TelegramClientAccount"("telegramUserId");
CREATE INDEX "TelegramClientAccount_ownerUserId_status_idx" ON "TelegramClientAccount"("ownerUserId", "status");

CREATE TABLE "TelegramClientState" (
    "accountId" TEXT NOT NULL PRIMARY KEY,
    "pts" INTEGER,
    "qts" INTEGER,
    "updatesDate" DATETIME,
    "seq" INTEGER,
    "lastDifferenceAt" DATETIME,
    "lastSuccessAt" DATETIME,
    "lastHeartbeatAt" DATETIME,
    "lastErrorAt" DATETIME,
    "lastErrorCode" TEXT,
    "leaseOwnerId" TEXT,
    "leaseToken" TEXT,
    "leaseExpiresAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TelegramClientState_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "TelegramClientAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "TelegramClientSourceAuth" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dataSourceId" TEXT NOT NULL,
    "clientAccountId" TEXT NOT NULL,
    "accessHashRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "authorizedAt" DATETIME,
    "activatedAt" DATETIME,
    "activationPts" INTEGER,
    "activationQts" INTEGER,
    "activationDate" DATETIME,
    "channelPts" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TelegramClientSourceAuth_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TelegramClientSourceAuth_clientAccountId_fkey" FOREIGN KEY ("clientAccountId") REFERENCES "TelegramClientAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TelegramClientSourceAuth_dataSourceId_clientAccountId_key" ON "TelegramClientSourceAuth"("dataSourceId", "clientAccountId");

-- SQLite cannot add a table CHECK with ALTER TABLE. CollectionRun has no rows,
-- so it is rebuilt with clientAccountId and a check that a run is not both bot and client.
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_CollectionRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dataSourceId" TEXT NOT NULL,
    "botUserId" TEXT,
    "clientAccountId" TEXT,
    "firstUpdateId" BIGINT,
    "lastUpdateId" BIGINT,
    "startedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL,
    "receivedCount" INTEGER NOT NULL DEFAULT 0,
    "newMessageCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "errorDetail" TEXT,
    "collectorVersion" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CollectionRun_dataSourceId_fkey" FOREIGN KEY ("dataSourceId") REFERENCES "DataSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CollectionRun_botUserId_fkey" FOREIGN KEY ("botUserId") REFERENCES "TelegramPollingState" ("botUserId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CollectionRun_clientAccountId_fkey" FOREIGN KEY ("clientAccountId") REFERENCES "TelegramClientAccount" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CollectionRun_bot_or_client_check" CHECK (NOT ("botUserId" IS NOT NULL AND "clientAccountId" IS NOT NULL))
);

INSERT INTO "new_CollectionRun" (
    "id", "dataSourceId", "botUserId", "clientAccountId", "firstUpdateId", "lastUpdateId",
    "startedAt", "finishedAt", "status", "receivedCount", "newMessageCount", "skippedCount",
    "errorCount", "errorCode", "errorDetail", "collectorVersion", "createdAt"
)
SELECT
    "id", "dataSourceId", "botUserId", NULL, "firstUpdateId", "lastUpdateId",
    "startedAt", "finishedAt", "status", "receivedCount", "newMessageCount", "skippedCount",
    "errorCount", "errorCode", "errorDetail", "collectorVersion", "createdAt"
FROM "CollectionRun";

DROP TABLE "CollectionRun";
ALTER TABLE "new_CollectionRun" RENAME TO "CollectionRun";

CREATE INDEX "CollectionRun_dataSourceId_startedAt_idx" ON "CollectionRun"("dataSourceId", "startedAt");
CREATE INDEX "CollectionRun_status_startedAt_idx" ON "CollectionRun"("status", "startedAt");
CREATE UNIQUE INDEX "CollectionRun_id_dataSourceId_key" ON "CollectionRun"("id", "dataSourceId");
CREATE INDEX "CollectionRun_botUserId_startedAt_idx" ON "CollectionRun"("botUserId", "startedAt");
CREATE INDEX "CollectionRun_clientAccountId_startedAt_idx" ON "CollectionRun"("clientAccountId", "startedAt");

PRAGMA foreign_keys=ON;
