"use client";

import * as React from "react";
import { useParams } from "next/navigation";
import { ReceivePurchaseOrder } from "./ReceivePurchaseOrder";

/** Thin route: receive the goods on one purchase order (replaces the old Receive modal). */
export default function ReceivePurchaseOrderPage() {
  const params = useParams<{ id: string }>();
  return <ReceivePurchaseOrder id={params.id} />;
}
