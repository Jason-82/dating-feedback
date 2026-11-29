-- The test environment's AI testing tools (src/server/staging/ai/): a content-free model-call log,
-- why each interviewer line was the AI's or the script's, every extraction attempt with its reply
-- and dropped themes (encrypted), re-runs, grades, and test cases with their runs. Only the test
-- environment writes them, and every other environment empties them daily. They get what
-- 0003_lock_down_supabase_api gave every table: row level security with no policies, so Supabase's
-- automatic API serves nothing from them; 0003 already took away the API roles' default grants on
-- tables made later.
CREATE TABLE "test_case_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"batch" smallint NOT NULL,
	"position" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"config_problem" text,
	"outcome" text,
	"score" jsonb,
	"attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output_enc" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "test_case_results_status_check" CHECK ("test_case_results"."status" in ('queued','running','done','error','cancelled')),
	CONSTRAINT "test_case_results_error_check" CHECK ("test_case_results"."error" is null or "test_case_results"."error" in ('no_usable_reply','config_error','job_failed')),
	CONSTRAINT "test_case_results_config_problem_check" CHECK ("test_case_results"."config_problem" is null or "test_case_results"."config_problem" in ('authentication','permission','model_not_found','billing','spend_limit','account_on_hold')),
	CONSTRAINT "test_case_results_outcome_check" CHECK ("test_case_results"."outcome" is null or "test_case_results"."outcome" in ('pass','pass_with_differences','fail'))
);
--> statement-breakpoint
ALTER TABLE "test_case_results" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_case_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"extraction_version" text NOT NULL,
	"prompt_fingerprint" text NOT NULL,
	"scope" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"waiting" text,
	"case_count" integer NOT NULL,
	"batch_count" integer NOT NULL,
	"estimate" jsonb NOT NULL,
	"created_by_staff_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "test_case_runs_effort_check" CHECK ("test_case_runs"."effort" in ('low','medium','high')),
	CONSTRAINT "test_case_runs_scope_check" CHECK ("test_case_runs"."scope" in ('all','one')),
	CONSTRAINT "test_case_runs_status_check" CHECK ("test_case_runs"."status" in ('queued','running','done','cancelled')),
	CONSTRAINT "test_case_runs_waiting_check" CHECK ("test_case_runs"."waiting" is null or "test_case_runs"."waiting" in ('over_budget'))
);
--> statement-breakpoint
ALTER TABLE "test_case_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"origin" text DEFAULT 'saved_answer' NOT NULL,
	"title_enc" text NOT NULL,
	"context" text NOT NULL,
	"transcript_enc" text NOT NULL,
	"responder_enc" text NOT NULL,
	"user_message_chars" integer NOT NULL,
	"quick_taps" jsonb,
	"expected" jsonb NOT NULL,
	"notes_enc" text,
	"original_enc" text,
	"source_extraction_version" text,
	"source_prompt_fingerprint" text,
	"source_interview_prompt_version" text,
	"created_by_staff_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "test_cases_origin_check" CHECK ("test_cases"."origin" in ('saved_answer')),
	CONSTRAINT "test_cases_context_check" CHECK ("test_cases"."context" in ('single_date','ended_after_dates'))
);
--> statement-breakpoint
ALTER TABLE "test_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_experiments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"interview_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"waiting" text,
	"failure" text,
	"config_problem" text,
	"extraction_version" text,
	"prompt_fingerprint" text,
	"requested_by_staff_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "test_experiments_effort_check" CHECK ("test_experiments"."effort" in ('low','medium','high')),
	CONSTRAINT "test_experiments_status_check" CHECK ("test_experiments"."status" in ('queued','running','done','failed')),
	CONSTRAINT "test_experiments_waiting_check" CHECK ("test_experiments"."waiting" is null or "test_experiments"."waiting" in ('over_budget')),
	CONSTRAINT "test_experiments_failure_check" CHECK ("test_experiments"."failure" is null or "test_experiments"."failure" in ('no_usable_reply','config_error','transcript_gone','job_failed')),
	CONSTRAINT "test_experiments_config_problem_check" CHECK ("test_experiments"."config_problem" is null or "test_experiments"."config_problem" in ('authentication','permission','model_not_found','billing','spend_limit','account_on_hold'))
);
--> statement-breakpoint
ALTER TABLE "test_experiments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_extraction_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"interview_id" uuid NOT NULL,
	"experiment_id" uuid,
	"run_id" uuid NOT NULL,
	"attempt" smallint NOT NULL,
	"model" text NOT NULL,
	"served_model" text,
	"effort" text NOT NULL,
	"extraction_version" text NOT NULL,
	"prompt_fingerprint" text NOT NULL,
	"prompt_chars" integer NOT NULL,
	"outcome" text NOT NULL,
	"config_problem" text,
	"http_status" smallint,
	"issues" jsonb,
	"safety_flag" boolean,
	"turning_point_stage" text,
	"kept_count" smallint,
	"dropped_count" smallint,
	"latency_ms" integer NOT NULL,
	"fallback_used" boolean DEFAULT false NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"raw_reply_enc" text,
	"items_enc" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "test_extraction_attempts_attempt_check" CHECK ("test_extraction_attempts"."attempt" between 1 and 2),
	CONSTRAINT "test_extraction_attempts_effort_check" CHECK ("test_extraction_attempts"."effort" in ('low','medium','high')),
	CONSTRAINT "test_extraction_attempts_outcome_check" CHECK ("test_extraction_attempts"."outcome" in ('usable','not_json','wrong_shape','llm_refusal','llm_timeout','llm_max_tokens','llm_provider_error','llm_empty','llm_over_budget','llm_config_error')),
	CONSTRAINT "test_extraction_attempts_config_problem_check" CHECK ("test_extraction_attempts"."config_problem" is null or "test_extraction_attempts"."config_problem" in ('authentication','permission','model_not_found','billing','spend_limit','account_on_hold')),
	CONSTRAINT "test_extraction_attempts_stage_check" CHECK ("test_extraction_attempts"."turning_point_stage" is null or "test_extraction_attempts"."turning_point_stage" in ('before','first_impression','during','goodbye','after','unspecified'))
);
--> statement-breakpoint
ALTER TABLE "test_extraction_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_grades" (
	"id" uuid PRIMARY KEY NOT NULL,
	"interview_id" uuid NOT NULL,
	"verdict" text,
	"interviewer_rating" text,
	"marks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expected_safety_flag" boolean,
	"bad_questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes_enc" text,
	"saved_test_case_id" uuid,
	"graded_by_staff_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "test_grades_verdict_check" CHECK ("test_grades"."verdict" is null or "test_grades"."verdict" in ('good','needs_work','wrong')),
	CONSTRAINT "test_grades_interviewer_rating_check" CHECK ("test_grades"."interviewer_rating" is null or "test_grades"."interviewer_rating" in ('natural','okay','awkward'))
);
--> statement-breakpoint
ALTER TABLE "test_grades" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_interview_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"interview_id" uuid NOT NULL,
	"entry_index" integer NOT NULL,
	"decision" text NOT NULL,
	"replaced" text,
	"attempts" jsonb NOT NULL,
	"replies_enc" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "test_interview_steps_entry_index_check" CHECK ("test_interview_steps"."entry_index" >= 0),
	CONSTRAINT "test_interview_steps_decision_check" CHECK ("test_interview_steps"."decision" in ('ai_question','ai_follow_up','script_question','ai_closing','script_closing','ai_flagged')),
	CONSTRAINT "test_interview_steps_replaced_check" CHECK ("test_interview_steps"."replaced" is null or "test_interview_steps"."replaced" in ('model_failed','follow_up_not_allowed','topic_not_forward'))
);
--> statement-breakpoint
ALTER TABLE "test_interview_steps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "test_llm_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"called_at" timestamp with time zone NOT NULL,
	"purpose" text NOT NULL,
	"model" text NOT NULL,
	"served_model" text,
	"effort" text NOT NULL,
	"outcome" text NOT NULL,
	"config_problem" text,
	"error_class" text,
	"http_status" smallint,
	"fallback_used" boolean DEFAULT false NOT NULL,
	"latency_ms" integer NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	CONSTRAINT "test_llm_calls_purpose_check" CHECK ("test_llm_calls"."purpose" in ('interview_turn','extraction','extraction_experiment','model_check')),
	CONSTRAINT "test_llm_calls_effort_check" CHECK ("test_llm_calls"."effort" in ('low','medium','high')),
	CONSTRAINT "test_llm_calls_outcome_check" CHECK ("test_llm_calls"."outcome" in ('ok','refusal','timeout','max_tokens','provider_error','empty','over_budget','config_error')),
	CONSTRAINT "test_llm_calls_config_problem_check" CHECK ("test_llm_calls"."config_problem" is null or "test_llm_calls"."config_problem" in ('authentication','permission','model_not_found','billing','spend_limit','account_on_hold'))
);
--> statement-breakpoint
ALTER TABLE "test_llm_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "test_case_results" ADD CONSTRAINT "test_case_results_run_id_test_case_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."test_case_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case_results" ADD CONSTRAINT "test_case_results_case_id_test_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."test_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_case_runs" ADD CONSTRAINT "test_case_runs_created_by_staff_id_staff_users_id_fk" FOREIGN KEY ("created_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_cases" ADD CONSTRAINT "test_cases_created_by_staff_id_staff_users_id_fk" FOREIGN KEY ("created_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_experiments" ADD CONSTRAINT "test_experiments_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_experiments" ADD CONSTRAINT "test_experiments_requested_by_staff_id_staff_users_id_fk" FOREIGN KEY ("requested_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_extraction_attempts" ADD CONSTRAINT "test_extraction_attempts_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_extraction_attempts" ADD CONSTRAINT "test_extraction_attempts_experiment_id_test_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."test_experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_grades" ADD CONSTRAINT "test_grades_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_grades" ADD CONSTRAINT "test_grades_saved_test_case_id_test_cases_id_fk" FOREIGN KEY ("saved_test_case_id") REFERENCES "public"."test_cases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_grades" ADD CONSTRAINT "test_grades_graded_by_staff_id_staff_users_id_fk" FOREIGN KEY ("graded_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_interview_steps" ADD CONSTRAINT "test_interview_steps_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "test_case_results_run_case_unique" ON "test_case_results" USING btree ("run_id","case_id");--> statement-breakpoint
CREATE INDEX "test_case_results_run_batch_idx" ON "test_case_results" USING btree ("run_id","batch");--> statement-breakpoint
CREATE INDEX "test_case_results_case_finished_idx" ON "test_case_results" USING btree ("case_id","finished_at");--> statement-breakpoint
CREATE INDEX "test_case_runs_created_idx" ON "test_case_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "test_cases_created_idx" ON "test_cases" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "test_experiments_interview_created_idx" ON "test_experiments" USING btree ("interview_id","created_at");--> statement-breakpoint
CREATE INDEX "test_experiments_batch_idx" ON "test_experiments" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "test_extraction_attempts_interview_created_idx" ON "test_extraction_attempts" USING btree ("interview_id","created_at");--> statement-breakpoint
CREATE INDEX "test_extraction_attempts_experiment_idx" ON "test_extraction_attempts" USING btree ("experiment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "test_grades_interview_unique" ON "test_grades" USING btree ("interview_id");--> statement-breakpoint
CREATE UNIQUE INDEX "test_interview_steps_entry_unique" ON "test_interview_steps" USING btree ("interview_id","entry_index");--> statement-breakpoint
CREATE INDEX "test_llm_calls_called_idx" ON "test_llm_calls" USING btree ("called_at");