CREATE TABLE "all_time_views" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"n_responses" integer NOT NULL,
	"content" jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_magic_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"email" text NOT NULL,
	"purpose" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_magic_links_purpose_check" CHECK ("auth_magic_links"."purpose" in ('requester','staff'))
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid,
	"staff_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "auth_sessions_subject_check" CHECK (("auth_sessions"."user_id" is null) <> ("auth_sessions"."staff_id" is null))
);
--> statement-breakpoint
CREATE TABLE "dates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"label_enc" text NOT NULL,
	"date_of_date" date NOT NULL,
	"met_via" text NOT NULL,
	"outcome" text,
	"asked_on" date,
	"outcome_at" timestamp with time zone,
	"reminder_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dates_met_via_check" CHECK ("dates"."met_via" in ('dance_or_class','app','friends','event','work','other')),
	CONSTRAINT "dates_outcome_check" CHECK ("dates"."outcome" is null or "dates"."outcome" in ('waiting','yes','no','ended','i_ended','not_asked')),
	CONSTRAINT "dates_waiting_needs_asked_on" CHECK ("dates"."outcome" is distinct from 'waiting' or "dates"."asked_on" is not null)
);
--> statement-breakpoint
CREATE TABLE "interviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"response_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"prompt_version" text NOT NULL,
	"context" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"turns" integer DEFAULT 0 NOT NULL,
	"state" jsonb NOT NULL,
	"transcript_enc" text,
	"transcript_purge_after" timestamp with time zone,
	"transcript_deleted_at" timestamp with time zone,
	"turning_point_stage" text,
	"safety_flag" boolean DEFAULT false NOT NULL,
	"self_harm_flag" boolean DEFAULT false NOT NULL,
	"minor_flag" boolean DEFAULT false NOT NULL,
	"extraction_status" text DEFAULT 'pending' NOT NULL,
	"extraction_version" text,
	"extracted_at" timestamp with time zone,
	CONSTRAINT "interviews_context_check" CHECK ("interviews"."context" in ('single_date','ended_after_dates')),
	CONSTRAINT "interviews_end_reason_check" CHECK ("interviews"."end_reason" is null or "interviews"."end_reason" in ('completed','responder_done','turn_cap','time_cap','abandoned','safety','self_harm','minor','closed')),
	CONSTRAINT "interviews_extraction_status_check" CHECK ("interviews"."extraction_status" in ('pending','queued','done','failed','skipped')),
	CONSTRAINT "interviews_stage_check" CHECK ("interviews"."turning_point_stage" is null or "interviews"."turning_point_stage" in ('before','first_impression','during','goodbye','after','unspecified'))
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"run_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"last_error" text,
	"locked_at" timestamp with time zone,
	"dedupe_key" text,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "jobs_status_check" CHECK ("jobs"."status" in ('queued','running','done','failed'))
);
--> statement-breakpoint
CREATE TABLE "moderation_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"reason" text NOT NULL,
	"staff_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "moderation_actions_action_check" CHECK ("moderation_actions"."action" in ('warn','suspend','unsuspend','ban'))
);
--> statement-breakpoint
CREATE TABLE "moderation_flags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_staff_id" uuid,
	CONSTRAINT "moderation_flags_reason_check" CHECK ("moderation_flags"."reason" in ('stops','safety_report','minor_signal','pace_pattern','fast_answers'))
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"period" text NOT NULL,
	"n_responses" integer NOT NULL,
	"content" jsonb NOT NULL,
	"released_at" timestamp with time zone NOT NULL,
	"rating" smallint,
	"new_info" boolean,
	"feedback_at" timestamp with time zone,
	CONSTRAINT "reports_period_check" CHECK ("reports"."period" ~ '^[0-9]{4}-[0-9]{2}$'),
	CONSTRAINT "reports_rating_check" CHECK ("reports"."rating" is null or "reports"."rating" between 1 and 5),
	CONSTRAINT "reports_min_responses_check" CHECK ("reports"."n_responses" >= 3)
);
--> statement-breakpoint
CREATE TABLE "requester_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "requester_events_kind_check" CHECK ("requester_events"."kind" in ('link_created','link_stopped','link_wrong_person','fast_answer'))
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"date_id" uuid,
	"user_id" uuid NOT NULL,
	"template_id" text NOT NULL,
	"context" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'live' NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "requests_status_check" CHECK ("requests"."status" in ('live','expired','stopped','wrong_person','withdrawn')),
	CONSTRAINT "requests_template_check" CHECK ("requests"."template_id" in ('after_no','after_silence','after_ended','link_only')),
	CONSTRAINT "requests_context_check" CHECK ("requests"."context" in ('single_date','ended_after_dates'))
);
--> statement-breakpoint
CREATE TABLE "responder_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"consent_version" text NOT NULL,
	"age_confirmed_at" timestamp with time zone NOT NULL,
	"resume_token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "responses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"responder_session_id" uuid,
	"is_shadow" boolean DEFAULT false NOT NULL,
	"responder_group_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"quick_submitted_at" timestamp with time zone,
	"quick_stage" text,
	"completed_at" timestamp with time zone,
	"turning_point_stage" text,
	"has_content" boolean DEFAULT false NOT NULL,
	"safety_flag" boolean DEFAULT false NOT NULL,
	"minor_flag" boolean DEFAULT false NOT NULL,
	"excluded_reason" text,
	"report_id" uuid,
	CONSTRAINT "responses_stage_check" CHECK ("responses"."turning_point_stage" is null or "responses"."turning_point_stage" in ('before','first_impression','during','goodbye','after','unspecified')),
	CONSTRAINT "responses_quick_stage_check" CHECK ("responses"."quick_stage" is null or "responses"."quick_stage" in ('before','first_impression','during','goodbye','after','unspecified')),
	CONSTRAINT "responses_excluded_check" CHECK ("responses"."excluded_reason" is null or "responses"."excluded_reason" in ('safety','self_harm','minor'))
);
--> statement-breakpoint
CREATE TABLE "safety_reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid,
	"user_id" uuid,
	"source" text NOT NULL,
	"category" text NOT NULL,
	"details_enc" text,
	"transcript_enc" text,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution" text,
	"created_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_staff_id" uuid,
	"content_purge_after" timestamp with time zone NOT NULL,
	"content_deleted_at" timestamp with time zone,
	CONSTRAINT "safety_reports_source_check" CHECK ("safety_reports"."source" in ('form','interviewer_flag','extraction_flag','keyword_screen')),
	CONSTRAINT "safety_reports_category_check" CHECK ("safety_reports"."category" in ('pressure_or_coercion','threats','physical_harm','stalking_or_unwanted_contact','felt_unsafe','other','unspecified')),
	CONSTRAINT "safety_reports_status_check" CHECK ("safety_reports"."status" in ('open','closed'))
);
--> statement-breakpoint
CREATE TABLE "staff_access_log" (
	"id" uuid PRIMARY KEY NOT NULL,
	"staff_id" uuid NOT NULL,
	"object_type" text NOT NULL,
	"object_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "staff_access_log_object_type_check" CHECK ("staff_access_log"."object_type" in ('safety_report','interview_transcript','user','taxonomy_other'))
);
--> statement-breakpoint
CREATE TABLE "staff_users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"role" text DEFAULT 'moderator' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "staff_users_role_check" CHECK ("staff_users"."role" in ('moderator','admin'))
);
--> statement-breakpoint
CREATE TABLE "taxonomy" (
	"code" text NOT NULL,
	"version" integer NOT NULL,
	"group" text NOT NULL,
	"negative_line" text,
	"positive_line" text,
	"quick_line" text,
	CONSTRAINT "taxonomy_code_version_pk" PRIMARY KEY("code","version")
);
--> statement-breakpoint
CREATE TABLE "theme_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"response_id" uuid NOT NULL,
	"interview_id" uuid,
	"source" text NOT NULL,
	"code" text NOT NULL,
	"polarity" text NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"paraphrase_enc" text,
	"paraphrase_purge_after" timestamp with time zone,
	"specificity" smallint NOT NULL,
	"confidence" real NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "theme_items_source_check" CHECK ("theme_items"."source" in ('quick','interview')),
	CONSTRAINT "theme_items_polarity_check" CHECK ("theme_items"."polarity" in ('positive','negative')),
	CONSTRAINT "theme_items_kind_check" CHECK ("theme_items"."kind" in ('fixable','fit','no_spark','external')),
	CONSTRAINT "theme_items_stage_check" CHECK ("theme_items"."stage" in ('before','first_impression','during','goodbye','after','unspecified')),
	CONSTRAINT "theme_items_specificity_check" CHECK ("theme_items"."specificity" between 0 and 2),
	CONSTRAINT "theme_items_confidence_check" CHECK ("theme_items"."confidence" >= 0.5 and "theme_items"."confidence" <= 1),
	CONSTRAINT "theme_items_interview_source_check" CHECK (("theme_items"."source" = 'interview') = ("theme_items"."interview_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "user_identities_provider_check" CHECK ("user_identities"."provider" in ('google','apple'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"auth_provider" text NOT NULL,
	"first_name" text,
	"pronoun" text,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"plan" text DEFAULT 'beta' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"age_confirmed_at" timestamp with time zone,
	"onboarded_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "users_auth_provider_check" CHECK ("users"."auth_provider" in ('email','google','apple')),
	CONSTRAINT "users_pronoun_check" CHECK ("users"."pronoun" is null or "users"."pronoun" in ('he','she','they')),
	CONSTRAINT "users_status_check" CHECK ("users"."status" in ('active','suspended','banned')),
	CONSTRAINT "users_first_name_check" CHECK ("users"."first_name" is null or char_length("users"."first_name") between 1 and 40)
);
--> statement-breakpoint
ALTER TABLE "all_time_views" ADD CONSTRAINT "all_time_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_staff_id_staff_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dates" ADD CONSTRAINT "dates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_response_id_responses_id_fk" FOREIGN KEY ("response_id") REFERENCES "public"."responses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interviews" ADD CONSTRAINT "interviews_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_actions" ADD CONSTRAINT "moderation_actions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_actions" ADD CONSTRAINT "moderation_actions_staff_id_staff_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_flags" ADD CONSTRAINT "moderation_flags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_flags" ADD CONSTRAINT "moderation_flags_resolved_by_staff_id_staff_users_id_fk" FOREIGN KEY ("resolved_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requester_events" ADD CONSTRAINT "requester_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_date_id_dates_id_fk" FOREIGN KEY ("date_id") REFERENCES "public"."dates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responder_sessions" ADD CONSTRAINT "responder_sessions_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_responder_session_id_responder_sessions_id_fk" FOREIGN KEY ("responder_session_id") REFERENCES "public"."responder_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "responses" ADD CONSTRAINT "responses_report_id_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_reports" ADD CONSTRAINT "safety_reports_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_reports" ADD CONSTRAINT "safety_reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "safety_reports" ADD CONSTRAINT "safety_reports_resolved_by_staff_id_staff_users_id_fk" FOREIGN KEY ("resolved_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_access_log" ADD CONSTRAINT "staff_access_log_staff_id_staff_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_items" ADD CONSTRAINT "theme_items_response_id_responses_id_fk" FOREIGN KEY ("response_id") REFERENCES "public"."responses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_items" ADD CONSTRAINT "theme_items_interview_id_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."interviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_magic_links_token_unique" ON "auth_magic_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_magic_links_email_idx" ON "auth_magic_links" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_unique" ON "auth_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_sessions_user_idx" ON "auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_sessions_staff_idx" ON "auth_sessions" USING btree ("staff_id");--> statement-breakpoint
CREATE INDEX "dates_user_created_idx" ON "dates" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "interviews_response_unique" ON "interviews" USING btree ("response_id");--> statement-breakpoint
CREATE INDEX "interviews_request_idx" ON "interviews" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "interviews_open_idx" ON "interviews" USING btree ("ended_at","started_at");--> statement-breakpoint
CREATE INDEX "interviews_purge_idx" ON "interviews" USING btree ("transcript_purge_after");--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("status","run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_unique" ON "jobs" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "moderation_actions_user_idx" ON "moderation_actions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "moderation_flags_open_idx" ON "moderation_flags" USING btree ("resolved_at","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "moderation_flags_one_open_per_reason" ON "moderation_flags" USING btree ("user_id","reason") WHERE "moderation_flags"."resolved_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_user_period_unique" ON "reports" USING btree ("user_id","period");--> statement-breakpoint
CREATE INDEX "requester_events_user_kind_created_idx" ON "requester_events" USING btree ("user_id","kind","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "requests_date_unique" ON "requests" USING btree ("date_id");--> statement-breakpoint
CREATE UNIQUE INDEX "requests_token_unique" ON "requests" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "requests_user_created_idx" ON "requests" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "responder_sessions_request_idx" ON "responder_sessions" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "responder_sessions_resume_unique" ON "responder_sessions" USING btree ("resume_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "responses_one_pooled_per_request" ON "responses" USING btree ("request_id") WHERE "responses"."is_shadow" = false;--> statement-breakpoint
CREATE UNIQUE INDEX "responses_session_unique" ON "responses" USING btree ("responder_session_id");--> statement-breakpoint
CREATE INDEX "responses_request_idx" ON "responses" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "responses_user_idx" ON "responses" USING btree ("user_id","completed_at");--> statement-breakpoint
CREATE INDEX "safety_reports_status_idx" ON "safety_reports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "safety_reports_user_idx" ON "safety_reports" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "staff_access_log_object_idx" ON "staff_access_log" USING btree ("object_type","object_id");--> statement-breakpoint
CREATE UNIQUE INDEX "staff_users_email_unique" ON "staff_users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "theme_items_response_idx" ON "theme_items" USING btree ("response_id");--> statement-breakpoint
CREATE INDEX "theme_items_code_idx" ON "theme_items" USING btree ("code");--> statement-breakpoint
CREATE INDEX "theme_items_paraphrase_purge_idx" ON "theme_items" USING btree ("paraphrase_purge_after");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_provider_subject_unique" ON "user_identities" USING btree ("provider","subject");--> statement-breakpoint
CREATE INDEX "user_identities_user_idx" ON "user_identities" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" USING btree ("email");