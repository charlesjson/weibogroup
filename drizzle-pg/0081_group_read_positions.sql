CREATE TABLE "group_read_positions" (
	"owner_user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	"message_time" integer NOT NULL,
	CONSTRAINT "group_read_positions_owner_user_id_account_id_group_id_pk" PRIMARY KEY("owner_user_id","account_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "group_read_positions" ADD CONSTRAINT "group_read_positions_owner_user_id_app_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_read_positions" ADD CONSTRAINT "group_read_positions_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;