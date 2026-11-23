-- Creator reward badges look up a post's POST Earn rows by "typeId".
CREATE INDEX "Earn.typeId_type_index" ON "Earn"("typeId", "type");
