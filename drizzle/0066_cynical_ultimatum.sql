DROP INDEX "shipments_one_active_per_order";--> statement-breakpoint
ALTER TABLE "shipments" ALTER COLUMN "courier_shipment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "shipments" ALTER COLUMN "tracking_number" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "client_reference" text;--> statement-breakpoint
CREATE UNIQUE INDEX "shipments_one_open_per_order" ON "shipments" USING btree ("order_id") WHERE state in ('pending', 'active');