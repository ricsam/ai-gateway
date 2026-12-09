-- Google Vertex AI as a second model provider. vertex_configuration holds the
-- project, default location and encrypted API key (one row, like
-- aws_configuration). thought_signatures keeps the Gemini thought signatures
-- of tool calls and answers, which OpenAI-format clients drop and Gemini needs
-- back; rows belong to one user and upstream model, expire after days of
-- disuse and are deleted with their user. Existing models stay on Bedrock.
CREATE TABLE "thought_signatures" (
	"user_id" text NOT NULL,
	"model_id" text NOT NULL,
	"lookup_key" text NOT NULL,
	"signature" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "thought_signatures_user_id_model_id_lookup_key_pk" PRIMARY KEY("user_id","model_id","lookup_key")
);
--> statement-breakpoint
CREATE TABLE "vertex_configuration" (
	"id" text PRIMARY KEY DEFAULT 'main' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"project_id" text,
	"default_location" text,
	"api_key_envelope" text,
	"last_tested_at" timestamp with time zone,
	"last_test_succeeded" boolean,
	"last_test_message" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vertex_configuration_singleton_check" CHECK ("vertex_configuration"."id" = 'main')
);
--> statement-breakpoint
ALTER TABLE "thought_signatures" ADD CONSTRAINT "thought_signatures_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thought_signatures_expires_idx" ON "thought_signatures" USING btree ("expires_at");--> statement-breakpoint
INSERT INTO "vertex_configuration" ("id", "updated_at") VALUES ('main', now()) ON CONFLICT ("id") DO NOTHING;
