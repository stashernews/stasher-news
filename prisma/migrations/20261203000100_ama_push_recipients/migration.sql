CREATE TABLE "AmaPushRecipient" (
    "amaId" INTEGER NOT NULL REFERENCES "Ama"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    PRIMARY KEY ("amaId", "startsAt", "kind", "userId")
);
