-- repair existing non-positive rows before the constraints are added
UPDATE "Upload" SET "size" = 1 WHERE "size" <= 0;
UPDATE "Upload" SET "width" = NULL WHERE "width" < 0;
UPDATE "Upload" SET "height" = NULL WHERE "height" < 0;

ALTER TABLE "Upload" ADD CONSTRAINT "Upload_size_positive" CHECK ("size" > 0);
ALTER TABLE "Upload" ADD CONSTRAINT "Upload_width_nonnegative" CHECK ("width" IS NULL OR "width" >= 0);
ALTER TABLE "Upload" ADD CONSTRAINT "Upload_height_nonnegative" CHECK ("height" IS NULL OR "height" >= 0);
