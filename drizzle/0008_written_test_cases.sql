ALTER TABLE "test_cases" DROP CONSTRAINT "test_cases_origin_check";--> statement-breakpoint
ALTER TABLE "test_case_results" ADD COLUMN "word_check" jsonb;--> statement-breakpoint
ALTER TABLE "test_cases" ADD COLUMN "source_file" text;--> statement-breakpoint
ALTER TABLE "test_cases" ADD COLUMN "must_not_appear_enc" text;--> statement-breakpoint
CREATE UNIQUE INDEX "test_cases_source_file_unique" ON "test_cases" USING btree ("source_file");--> statement-breakpoint
ALTER TABLE "test_cases" ADD CONSTRAINT "test_cases_source_file_check" CHECK (("test_cases"."origin" = 'written') = ("test_cases"."source_file" is not null));--> statement-breakpoint
ALTER TABLE "test_cases" ADD CONSTRAINT "test_cases_origin_check" CHECK ("test_cases"."origin" in ('saved_answer','written'));