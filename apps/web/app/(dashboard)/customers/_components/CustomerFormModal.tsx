"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useInvalidFocus } from "@/lib/form-errors";
import { z } from "zod";
import { FULFILL_PATH_VALUES } from "@routeflow/types";
import { useQueryClient } from "@tanstack/react-query";
import { Building2, ChevronDown, User } from "lucide-react";
import { Modal, Input, Textarea, Select, Button, useToast, cn } from "@routeflow/ui/web";
import { useCreateCustomer, useUpdateCustomer } from "@/lib/api/customers";
import { AddressAutocomplete } from "@/components/AddressAutocomplete";
import { closeListFirst, keepScreenFillingWindow } from "@/lib/keep-screen-filling-window";
import { isInternalEmail } from "@/lib/formatting";
import { useHasAddon } from "@/lib/api/tobacco";
import { SALES_AGENTS_ADDON } from "@/lib/api/addons";
import { useStaffFulfilment } from "@/lib/fulfilment-caps";
import { formFulfillPath, payloadFulfillPath } from "@/lib/customer-fulfill-path";
import { customerFormErrorCopy } from "@/lib/customer-form-error-copy";
import { safeTextErrorCopy } from "@/lib/safe-text-error-copy";
import { useSalesAgents } from "@/lib/api/sales-agents";
import { AgentFormModal } from "../../sales-agents/_components/AgentFormModal";
import { clearableField } from "@/lib/contact-person-payload";
import { useStaffAccess } from "@/lib/staff-access";
import { creditLimitForSubmit, isCreditLimitInput } from "@/lib/customer-credit-limit";

// ─── Schema ───────────────────────────────────────────────────────────────────

const customerSchema = z
  .object({
    customerType: z.enum(["BUSINESS", "INDIVIDUAL"]),
    // Default fulfillment for orders created for this customer — ROUTE (delivery
    // route) vs SHIP (supplier/carrier-shipped, excluded from trip/route dispatch).
    // Orders still get their own per-order override in CreateOrderModal.
    fulfillPath: z.enum(FULFILL_PATH_VALUES).optional(),
    // Business-specific
    businessName: z.string().optional().or(z.literal("")),
    customerNumber: z.string().optional(),
    contactName: z.string().optional().or(z.literal("")),
    // Individual-specific
    salutation: z.string().optional(),
    firstName: z.string().optional().or(z.literal("")),
    lastName: z.string().optional().or(z.literal("")),
    // Shared contact
    phone: z.string().min(7, "Enter a valid phone number").optional().or(z.literal("")),
    mobile: z.string().optional().or(z.literal("")),
    email: z.string().email("Enter a valid email").optional().or(z.literal("")),
    // Account
    currency: z.string().optional(),
    creditLimit: z
      .string()
      .optional()
      .refine(isCreditLimitInput, "Enter an amount like 500 or 500.50"),
    taxId: z.string().optional().or(z.literal("")),
    isTaxExempt: z.boolean().optional(),
    notes: z.string().optional(),
    // Address
    street: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
    addressType: z.enum(["BILLING", "SHIPPING"]).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.customerType === "BUSINESS") {
      if (!data.businessName?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["businessName"],
          message: "Business name is required",
        });
      }
      if (!data.contactName?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contactName"],
          message: "Contact name is required",
        });
      }
    } else {
      if (!data.firstName?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["firstName"],
          message: "First name is required",
        });
      }
      if (!data.lastName?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lastName"],
          message: "Last name is required",
        });
      }
    }
  });

type CustomerFormValues = z.infer<typeof customerSchema>;

// ─── Props ────────────────────────────────────────────────────────────────────

export interface CustomerFormModalProps {
  isOpen: boolean;
  onClose: () => void;
  mode: "add" | "edit";
  /** W-1041: a sale's "new customer" door. Called with the new customer after the toast, before `onClose`. */
  onCreated?: (customer: { id: string; businessName: string; [k: string]: unknown }) => void;
  /** W-1041: the typed search, prefilled as the business name of a new customer. */
  initialName?: string;
  /** W-1041: false lets a new customer save without an address (the sale does not need one). Default true. */
  addressRequired?: boolean;
  initialData?: {
    id?: string;
    isWalkIn?: boolean | null;
    businessName: string;
    customerNumber?: string | null;
    contactName: string;
    phone?: string;
    mobile?: string;
    email?: string;
    customerType?: string;
    displayName?: string;
    salutation?: string;
    firstName?: string;
    lastName?: string;
    /** Never sent by the server (SA-1084): the form is write-only for the tax ID. */
    taxId?: string;
    /** The last 4 characters of the tax ID on file; `null` or absent when none is. */
    taxIdLast4?: string | null;
    isTaxExempt?: boolean;
    creditLimit?: number | string | null;
    currency?: string;
    /** ROUTE (default), SHIP or PICKUP — this customer's own fulfillment default. */
    fulfillPath?: string;
    user?: { email?: string };
    notes?: string;
    addresses?: {
      line1?: string;
      street?: string;
      city?: string;
      zip?: string;
      addressType?: string;
    }[];
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildDefaultValues(
  initialData?: CustomerFormModalProps["initialData"],
  newCustomerFulfillPath: "ROUTE" | "SHIP" = "ROUTE",
  initialName = "",
): CustomerFormValues {
  if (!initialData) {
    return {
      customerType: "BUSINESS",
      fulfillPath: newCustomerFulfillPath,
      businessName: initialName,
      contactName: "",
      salutation: "",
      firstName: "",
      lastName: "",
      phone: "",
      mobile: "",
      email: "",
      currency: "USD",
      creditLimit: "",
      taxId: "",
      isTaxExempt: false,
      notes: "",
      street: "",
      city: "",
      state: "",
      zip: "",
      addressType: "BILLING",
    };
  }
  return {
    customerType: (initialData.customerType as "BUSINESS" | "INDIVIDUAL") ?? "BUSINESS",
    fulfillPath: formFulfillPath(initialData.fulfillPath),
    businessName: initialData.businessName ?? "",
    customerNumber: initialData.customerNumber ?? "",
    contactName: initialData.contactName ?? "",
    salutation: initialData.salutation ?? "",
    firstName: initialData.firstName ?? "",
    lastName: initialData.lastName ?? "",
    phone: initialData.phone ?? "",
    mobile: initialData.mobile ?? "",
    // Don't surface the internal sentinel minted for emailless/CSV-imported customers —
    // from EITHER source: CSV import writes `<name>@imported.local` onto Customer.email
    // itself, not just the linked User. (Saving with the field left blank then scrubs
    // the stored sentinel — the update payload sends "" which the API clears to null.)
    email: [initialData.email, initialData.user?.email].find((e) => e && !isInternalEmail(e)) ?? "",
    currency: initialData.currency ?? "USD",
    // `!= null`, not truthiness: a stored $0 limit is a real limit and must show as 0 (B1018).
    creditLimit: initialData.creditLimit != null ? String(initialData.creditLimit) : "",
    // The stored tax ID is never loaded (SA-1084): the box starts blank and a blank box keeps what is on file.
    taxId: "",
    isTaxExempt: initialData.isTaxExempt ?? false,
    notes: initialData.notes ?? "",
    street: initialData.addresses?.[0]?.line1 ?? initialData.addresses?.[0]?.street ?? "",
    city: initialData.addresses?.[0]?.city ?? "",
    state: "",
    zip: initialData.addresses?.[0]?.zip ?? "",
    addressType: (initialData.addresses?.[0]?.addressType as "BILLING" | "SHIPPING") ?? "BILLING",
  };
}

// ─── Component ────────────────────────────────────────────────────────────────

/** SA-1071 C2: the fields a sale's door shows without opening "More details". */
const DOOR_SHORT_FIELDS = ["businessName", "firstName", "lastName", "salutation", "phone", "email"];

/** SA-1071 C1: the first field in the form a person can see and has not filled in. */
function firstEmptyField(root: HTMLElement | null): HTMLElement | null {
  for (const el of Array.from(root?.querySelectorAll<HTMLInputElement>("input, textarea") ?? [])) {
    if (["checkbox", "radio", "hidden"].includes(el.type) || el.disabled) continue;
    if (el.closest("[hidden]")) continue;
    if (el.value.trim() === "") return el;
  }
  return null;
}

export function CustomerFormModal({
  isOpen,
  onClose,
  mode,
  initialData,
  onCreated,
  initialName,
  addressRequired = true,
}: CustomerFormModalProps) {
  const { toast } = useToast();
  // W-1041: inside a sale one name is enough (the contact name falls back to it) and the email sits under it.
  const door = !!onCreated;
  const router = useRouter();
  const qc = useQueryClient();
  const createCustomer = useCreateCustomer({ localErrorToast: true }); // the banner below shows errors
  const updateCustomer = useUpdateCustomer({ localErrorToast: true });

  // SA-1071 C2: a sale's door keeps all but name, phone and email behind "More details". It starts open when the sale needs an
  // address, and opens by itself when a field inside fails.
  const [moreOpen, setMoreOpen] = React.useState(addressRequired);
  // Remove clears the tax ID on file; a blank box alone keeps it (SA-1084).
  const [removeTaxId, setRemoveTaxId] = React.useState(false);
  const taxIdOnFile = initialData?.taxIdLast4 ?? null;
  const formRef = React.useRef<HTMLFormElement>(null);
  const [streetError, setStreetError] = React.useState("");
  const [cityError, setCityError] = React.useState("");
  const [zipError, setZipError] = React.useState("");

  // Add-mode-only: optional sales agent assignment at creation. Edit mode has
  // no reassignment path here — that lives in the customer page's agent box
  // (the PATCH customer route has no agent field; assignment-open lives
  // inside the engine's create() only).
  // W-3531: a ready-made access adds a customer without the account terms: those are the admin's.
  const { limited } = useStaffAccess();
  const hasSalesAgents = useHasAddon(SALES_AGENTS_ADDON) && !limited;
  // Fulfilment capabilities: the picker shows only when more than one method is on offer, and a NEW
  // customer starts on the account default (ROUTE for an account with no fulfilment mode).
  const staffFulfilment = useStaffFulfilment();
  const newCustomerPath = staffFulfilment.formDefault;
  // A customer stored as PICKUP keeps the picker, and its Pickup option, for the whole session: read once from the data the
  // form opened with, never from the live value (picking Ship would otherwise unmount the control at the moment of choosing).
  const openedOnPickup = formFulfillPath(initialData?.fulfillPath) === "PICKUP";
  const [salesAgentId, setSalesAgentId] = React.useState("");
  const [isAgentModalOpen, setIsAgentModalOpen] = React.useState(false);
  const { data: salesAgents } = useSalesAgents(
    { status: "ACTIVE" },
    { enabled: isOpen && hasSalesAgents && mode === "add" },
  );

  const {
    register,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors },
  } = useForm<CustomerFormValues>({
    resolver: (values, context, options) =>
      zodResolver(customerSchema)(
        door && values.customerType === "BUSINESS" && !values.contactName?.trim()
          ? // A blank business name always fails on businessName, so the stand-in is never submitted.
            { ...values, contactName: values.businessName?.trim() ? values.businessName : "-" }
          : values,
        context,
        options,
      ),
    // onInvalid (handleSubmit's second argument) is the single focus owner: it announces "Fix N field(s)" and
    // scrolls to the first invalid control, so a failed submit never looks like a dead button (row 328).
    shouldFocusError: false,
    defaultValues: buildDefaultValues(initialData, newCustomerPath, initialName),
  });
  const onInvalid = useInvalidFocus();

  const customerType = watch("customerType");
  // A typed tax ID always wins over Remove: typing means replace, so the box goes back to its replace state.
  const removingTaxId = removeTaxId && !watch("taxId")?.trim();
  const isBusiness = customerType === "BUSINESS";

  // Reset form whenever the modal opens or the customer changes
  React.useEffect(() => {
    if (isOpen) {
      createCustomer.reset();
      updateCustomer.reset();
      reset(buildDefaultValues(initialData, newCustomerPath, initialName));
      setStreetError("");
      setCityError("");
      setZipError("");
      setSalesAgentId("");
      setIsAgentModalOpen(false);
      setMoreOpen(addressRequired);
      // Remove belongs to one edit of one customer: a reopen or another customer starts from "keep".
      setRemoveTaxId(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialData]);

  // The fulfilment capability can arrive AFTER the modal opened: re-seed a NEW customer's default then,
  // so a ship-only account never keeps the ROUTE the form was first seeded with (the picker is hidden).
  React.useEffect(() => {
    if (isOpen && !initialData && staffFulfilment.known) setValue("fulfillPath", newCustomerPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staffFulfilment.known, newCustomerPath]);

  const innerError =
    Object.keys(errors).some((k) => !DOOR_SHORT_FIELDS.includes(k)) ||
    !!(streetError || cityError || zipError);
  React.useEffect(() => {
    if (door && innerError) setMoreOpen(true);
  }, [door, innerError]);

  const apiError = (createCustomer.error || updateCustomer.error) as Error | null;
  // B956: the form scrolls inside the modal, so a banner at the top is out of view after the address
  // is filled. Every refusal scrolls the banner into view; a refused name also focuses its field.
  // State (not a ref): the modal body mounts after this component, so the effect must wait for it.
  const [bannerEl, setBannerEl] = React.useState<HTMLDivElement | null>(null);
  const refusal = apiError ? safeTextErrorCopy(apiError) : null;
  const refusedField = (apiError as { response?: { data?: { field?: string } } } | null)?.response
    ?.data?.field;
  React.useEffect(() => {
    if (!apiError || !bannerEl) return;
    bannerEl.scrollIntoView?.({ block: "center", behavior: "smooth" });
    if (!refusal) return;
    // An INDIVIDUAL customer has no business-name field: its names come from first/last name.
    const target: "firstName" | "contactName" | "businessName" = !isBusiness
      ? "firstName"
      : refusedField === "contactName"
        ? "contactName"
        : "businessName";
    // Found in the DOM next to the banner (the Input wrapper does not expose RHF's field ref).
    const root: ParentNode = bannerEl.closest('[role="dialog"]') ?? document;
    root.querySelector<HTMLElement>(`[name="${target}"]`)?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiError, bannerEl]);
  const isPending = createCustomer.isPending || updateCustomer.isPending;

  const onSubmit = (data: CustomerFormValues) => {
    // Derive business-model fields for individual customers
    const fullName = `${data.firstName ?? ""} ${data.lastName ?? ""}`.trim();
    const resolvedBusinessName = isBusiness ? (data.businessName ?? "") : fullName;
    const resolvedContactName = isBusiness ? (data.contactName ?? "") : fullName;
    const resolvedDisplayName = isBusiness ? (data.businessName ?? "") : fullName;

    if (mode === "add") {
      // W-1041: a sale that needs no address saves without one, but a half-filled address is not dropped.
      const needAddress =
        addressRequired || [data.street, data.city, data.zip].some((v) => v?.trim());
      let hasAddressError = false;
      if (needAddress && !data.street?.trim()) {
        setStreetError("Required");
        hasAddressError = true;
      } else setStreetError("");
      if (needAddress && !data.city?.trim()) {
        setCityError("Required");
        hasAddressError = true;
      } else setCityError("");
      if (needAddress && !data.zip?.trim()) {
        setZipError("Required");
        hasAddressError = true;
      } else setZipError("");
      if (hasAddressError) return;

      // Username no longer depends on email (which is now optional) — derive it
      // from the email local-part when present, else from the business/contact name.
      const usernameBase =
        (data.email ? data.email.split("@")[0] : resolvedBusinessName || resolvedContactName || "")
          .replace(/[^a-z0-9]/gi, "")
          .toLowerCase()
          .slice(0, 24) || "customer";
      const username = `${usernameBase}_${Date.now().toString(36)}`;
      const addresses = needAddress
        ? [
            {
              line1: data.street!,
              city: data.city!,
              // Never default a blank state (it used to become "TX"): the selling-restrictions
              // engine keys off the address state, so a guessed one judges the customer in the
              // wrong jurisdiction and hides the "can't tell where" path. Blank stays blank.
              state: data.state?.trim() ?? "",
              zip: data.zip!,
              isDefault: true,
              label: "Main",
              addressType: data.addressType || "BILLING",
            },
          ]
        : undefined;

      createCustomer.mutate(
        {
          email: data.email || undefined,
          username,
          businessName: resolvedBusinessName,
          contactName: resolvedContactName,
          phone: data.phone || undefined,
          mobile: data.mobile || undefined,
          customerType: data.customerType,
          displayName: resolvedDisplayName,
          salutation: data.salutation || undefined,
          firstName: data.firstName || undefined,
          lastName: data.lastName || undefined,
          taxId: data.taxId || undefined,
          isTaxExempt: data.isTaxExempt || false,
          creditLimit: creditLimitForSubmit(data.creditLimit, "create", false),
          currency: data.currency || "USD",
          fulfillPath: payloadFulfillPath(
            data.fulfillPath,
            staffFulfilment.pickForm,
            staffFulfilment.staffDefault,
            newCustomerPath,
          ),
          notes: data.notes,
          addresses,
          ...(salesAgentId ? { salesAgentId } : {}),
        },
        {
          onSuccess: (created) => {
            toast({ title: "Customer added", variant: "success" });
            if (created?.customer) onCreated?.(created.customer);
            onClose();
          },
        },
      );
    } else {
      if (!initialData?.id) return;

      updateCustomer.mutate(
        {
          id: initialData.id,
          // Always send email — "" clears the stored address server-side (emptyToNull).
          // `|| undefined` here made an emptied field a silent no-op, so a bad or
          // sentinel email could never be removed.
          email: data.email ?? "",
          businessName: resolvedBusinessName,
          contactName: resolvedContactName,
          // Sent only when changed here, so saving another field never puts back a number a colleague has since changed.
          customerNumber:
            data.customerNumber === (initialData.customerNumber ?? "")
              ? undefined
              : clearableField(data.customerNumber, initialData.customerNumber),
          // B1033: an emptied optional field is an explicit null (the API stores null); `|| undefined`
          // made it a silent no-op and the old value stayed. Only a value the form actually loaded can be
          // cleared — an already-empty field is left out, so an edit can never wipe a column it never saw.
          phone: clearableField(data.phone, initialData.phone),
          mobile: clearableField(data.mobile, initialData.mobile),
          customerType: data.customerType,
          displayName: resolvedDisplayName,
          // #3206 follow-up: an emptied name field the form loaded is an explicit null (cleared); one
          // that was already empty is left out (contact-person-payload.ts).
          salutation: clearableField(data.salutation, initialData.salutation),
          firstName: clearableField(data.firstName, initialData.firstName),
          lastName: clearableField(data.lastName, initialData.lastName),
          // Write-only: a blank box leaves the value alone, a typed one replaces it, Remove clears it.
          taxId: data.taxId?.trim() || (removingTaxId ? null : undefined),
          isTaxExempt: data.isTaxExempt || false,
          creditLimit: creditLimitForSubmit(
            data.creditLimit,
            "update",
            initialData.creditLimit != null,
          ),
          currency: data.currency || "USD",
          fulfillPath: payloadFulfillPath(
            data.fulfillPath,
            staffFulfilment.pickForm,
            staffFulfilment.staffDefault,
            formFulfillPath(initialData.fulfillPath),
          ),
          notes: data.notes,
        },
        {
          onSuccess: () => {
            toast({ title: "Customer updated", variant: "success" });
            onClose();
          },
        },
      );
    }
  };

  const emailField = (
    <Input
      label="Email (optional)"
      type="email"
      placeholder={isBusiness ? "billing@acmeco.com" : "jane.doe@email.com"}
      register={register("email")}
      error={errors.email?.message}
    />
  );

  // SA-1071 C2: the fields both layouts use. The customers page lays them out as before; a sale's door shows the first three.
  const businessNameInput = (
    <Input
      label="Business Name"
      placeholder="Acme Co."
      register={register("businessName")}
      error={errors.businessName?.message}
    />
  );
  const contactNameInput = (
    <Input
      label={door ? "Contact Name (optional)" : "Contact Name"}
      placeholder={door ? "Same as business name" : "Jane Doe"}
      register={register("contactName")}
      error={errors.contactName?.message}
    />
  );
  const individualNames = (
    /* Individual: salutation + first + last */
    <div className="grid grid-cols-8 gap-3">
      <div className="col-span-2">
        <Select
          label="Salutation"
          options={[
            { value: "", label: "—" },
            { value: "Mr.", label: "Mr." },
            { value: "Mrs.", label: "Mrs." },
            { value: "Ms.", label: "Ms." },
            { value: "Dr.", label: "Dr." },
          ]}
          register={register("salutation")}
        />
      </div>
      <div className="col-span-3">
        <Input
          label="First Name"
          placeholder="Jane"
          register={register("firstName")}
          error={errors.firstName?.message}
        />
      </div>
      <div className="col-span-3">
        <Input
          label="Last Name"
          placeholder="Doe"
          register={register("lastName")}
          error={errors.lastName?.message}
        />
      </div>
    </div>
  );
  const phoneInput = (
    <Input
      label="Phone (optional)"
      type="tel"
      placeholder="(512) 555-0100"
      register={register("phone")}
      error={errors.phone?.message}
    />
  );
  const mobileInput = (
    <Input
      label="Mobile (optional)"
      type="tel"
      placeholder="(512) 555-0200"
      register={register("mobile")}
    />
  );

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title={mode === "add" ? "Add Customer" : "Edit Customer"}
      description={
        mode === "add"
          ? "Fill in the details to create a new customer account."
          : "Update the customer's information below."
      }
      // SA-1071 C1: a new customer opens with the cursor on the first empty field, not the close button.
      onOpenAutoFocus={
        mode === "add"
          ? (e) => {
              const first = firstEmptyField(formRef.current);
              if (!first) return;
              e.preventDefault();
              first.focus();
            }
          : undefined
      }
      onInteractOutside={keepScreenFillingWindow}
      onEscapeKeyDown={closeListFirst}
      className="max-w-2xl supports-[height:100dvh]:max-h-[92dvh]"
      footer={
        <>
          <Button variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="customer-form" loading={isPending}>
            {mode === "add" ? "Create Customer" : "Save Changes"}
          </Button>
        </>
      }
    >
      <form
        ref={formRef}
        id="customer-form"
        onSubmit={handleSubmit(onSubmit, (errs) => {
          if (door && Object.keys(errs).some((k) => !DOOR_SHORT_FIELDS.includes(k)))
            setMoreOpen(true);
          onInvalid(errs);
        })}
        noValidate
      >
        {/* API error banner */}
        {apiError && (
          <div
            ref={setBannerEl}
            role="alert"
            aria-live="assertive"
            className="mb-5 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-red-200"
          >
            {customerFormErrorCopy(apiError)}
          </div>
        )}

        {/* SA-1071 C2: on a sale's door the form is name, phone and email; the rest sits behind More details. */}
        {door && (
          <div className="mb-5 space-y-3">
            {isBusiness ? businessNameInput : individualNames}
            {phoneInput}
            {emailField}
            <button
              type="button"
              aria-expanded={moreOpen}
              aria-controls="customer-more-details"
              onClick={() => setMoreOpen((v) => !v)}
              className="inline-flex min-h-[44px] items-center gap-1 text-sm font-medium text-brand-600 hover:underline"
            >
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", moreOpen && "rotate-180")}
                aria-hidden="true"
              />
              More details
            </button>
          </div>
        )}
        <div id="customer-more-details" hidden={door && !moreOpen} className="space-y-5">
          {/* ── Customer Type Toggle ─────────────────────────────────────────── */}
          <section className="space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
              Customer Type
            </p>
            <div className="flex gap-2">
              {(["BUSINESS", "INDIVIDUAL"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setValue("customerType", t, { shouldValidate: false })}
                  className={cn(
                    "inline-flex flex-1 items-center justify-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium transition-colors",
                    customerType === t
                      ? "border-brand-500 bg-brand-50 text-brand-600"
                      : "border-surface-border bg-white text-navy/70 hover:border-brand-300",
                  )}
                >
                  {t === "BUSINESS" ? (
                    <Building2 className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <User className="h-4 w-4" aria-hidden="true" />
                  )}
                  {t === "BUSINESS" ? "Business" : "Individual"}
                </button>
              ))}
            </div>
          </section>

          {/* ── Name Fields (type-specific) ──────────────────────────────────── */}
          {!door && (
            <section className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
                {isBusiness ? "Business Info" : "Personal Info"}
              </p>
              {isBusiness ? (
                /* Business: company name + primary contact person */
                <div className="grid grid-cols-2 gap-3">
                  {businessNameInput}
                  {contactNameInput}
                </div>
              ) : (
                individualNames
              )}
            </section>
          )}
          {door && (
            <section className="grid grid-cols-2 gap-3">
              {isBusiness ? contactNameInput : null}
              {mobileInput}
            </section>
          )}
          {/* ── Sales agent (add mode only, flag-gated) ──────────────────────── */}
          {hasSalesAgents && mode === "add" && (
            <section className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
                Sales Agent
              </p>
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <Select
                    label="Sales agent (optional)"
                    value={salesAgentId}
                    onChange={(e) => setSalesAgentId(e.target.value)}
                    options={[
                      // A real selectable option, not `placeholder` — the shared Select
                      // renders a placeholder as a DISABLED option, which would make a
                      // picked agent impossible to un-pick.
                      { value: "", label: "No agent" },
                      ...(salesAgents ?? []).map((a) => ({ value: a.id, label: a.name })),
                    ]}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setIsAgentModalOpen(true)}
                >
                  + New agent
                </Button>
              </div>
            </section>
          )}

          {/* ── Contact Details (shared) ─────────────────────────────────────── */}
          {!door && (
            <section className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
                Contact Details
              </p>
              <div className="grid grid-cols-2 gap-3">
                {phoneInput}
                {mobileInput}
              </div>
              {emailField}
            </section>
          )}

          {/* ── Account ─────────────────────────────────────────────────────── */}
          <section className="space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">Account</p>
            {mode === "edit" && !initialData?.isWalkIn && (
              <Input
                label="Customer number (optional)"
                maxLength={20}
                register={register("customerNumber")}
              />
            )}
            {!limited && (
              <div className="grid grid-cols-2 gap-3">
                <Select
                  label="Currency"
                  options={[
                    { value: "USD", label: "USD ($)" },
                    { value: "EUR", label: "EUR (€)" },
                    { value: "GBP", label: "GBP (£)" },
                    { value: "CAD", label: "CAD (C$)" },
                  ]}
                  register={register("currency")}
                />
                <Input
                  label="Credit Limit (optional)"
                  type="number"
                  placeholder="0.00"
                  error={errors.creditLimit?.message}
                  register={register("creditLimit")}
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Input
                  label="Tax ID (optional)"
                  placeholder={
                    taxIdOnFile && !removingTaxId
                      ? `On file, ending ${taxIdOnFile}. Type to replace.`
                      : isBusiness
                        ? "XX-XXXXXXX"
                        : "SSN / ITIN"
                  }
                  register={register("taxId")}
                />
                {taxIdOnFile && (
                  <button
                    type="button"
                    className="mt-1 text-xs font-medium text-brand-600 hover:underline"
                    onClick={() => setRemoveTaxId((v) => !v)}
                  >
                    {removingTaxId ? "Keep the tax ID on file" : "Remove the tax ID on file"}
                  </button>
                )}
              </div>
              {!limited && (
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-sm text-navy cursor-pointer">
                    <input
                      type="checkbox"
                      {...register("isTaxExempt")}
                      className="h-4 w-4 rounded border-navy/30 accent-brand-500"
                    />
                    Tax Exempt
                  </label>
                </div>
              )}
            </div>
            {(staffFulfilment.choice || openedOnPickup) && (
              <div className="space-y-1">
                <Select
                  label="Default fulfillment"
                  options={[
                    ...staffFulfilment.formMethods.map((m) => ({
                      value: m,
                      label: m === "ROUTE" ? "Delivery route" : "Ship via carrier",
                    })),
                    // Shown only for a customer that already has it: the API does not let a form set PICKUP.
                    ...(openedOnPickup ? [{ value: "PICKUP", label: "Pickup (counter)" }] : []),
                  ]}
                  register={register("fulfillPath")}
                />
                {watch("fulfillPath") === "SHIP" && (
                  <p className="text-[11px] leading-snug text-navy/70">Ships via carrier.</p>
                )}
              </div>
            )}
          </section>

          {/* ── Primary Delivery Address (add mode only) ─────────────────────── */}
          {/* Edit mode used to prefill from addresses[0] only and the submit payload
              omitted address fields entirely — a silent discard of anything typed
              here. Addresses are now a full CRUD surface on the customer's own
              Addresses tab (mobile's CustomerForm already excludes them the same
              way in edit mode), so edit mode gets an honest link there instead. */}
          {mode === "add" ? (
            <section className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
                Primary Delivery Address{addressRequired ? "" : " (optional)"}
              </p>
              <div className="flex gap-2">
                {(["BILLING", "SHIPPING"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setValue("addressType", t)}
                    className={cn(
                      "rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
                      watch("addressType") === t
                        ? "border-brand-500 bg-brand-50 text-brand-600"
                        : "border-surface-border bg-white text-navy/70 hover:border-brand-300",
                    )}
                  >
                    {t === "BILLING" ? "Billing" : "Shipping"}
                  </button>
                ))}
              </div>
              <AddressAutocomplete
                label="Street"
                placeholder="123 Main St — start typing for suggestions"
                value={watch("street") ?? ""}
                onChange={(v) => setValue("street", v, { shouldDirty: true })}
                onAddressSelect={({ street, city, state, zip }) => {
                  setValue("street", street, { shouldDirty: true });
                  setValue("city", city, { shouldDirty: true });
                  setValue("state", state, { shouldDirty: true });
                  setValue("zip", zip, { shouldDirty: true });
                  setStreetError("");
                  setCityError("");
                  setZipError("");
                }}
                error={errors.street?.message || streetError}
              />
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <Input
                    label="City"
                    placeholder="Austin"
                    register={register("city")}
                    error={errors.city?.message || cityError}
                  />
                </div>
                <Input
                  label="State"
                  placeholder="TX"
                  register={register("state")}
                  error={errors.state?.message}
                />
              </div>
              <Input
                label="ZIP Code"
                placeholder="78701"
                register={register("zip")}
                error={errors.zip?.message || zipError}
              />
            </section>
          ) : (
            <div className="rounded-lg border border-dashed border-surface-border bg-surface-raised px-4 py-3">
              <p className="text-sm text-navy/70">
                Addresses are managed on the customer&apos;s{" "}
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    if (initialData?.id) {
                      router.push(`/customers/${initialData.id}?tab=addresses`);
                    }
                  }}
                  className="font-medium text-brand-500 hover:underline"
                >
                  Addresses tab
                </button>
                .
              </p>
            </div>
          )}

          {/* ── Notes ───────────────────────────────────────────────────────── */}
          <section className="space-y-2">
            <Textarea
              label="Notes (optional)"
              placeholder="Delivery instructions, special requirements…"
              register={register("notes")}
              error={errors.notes?.message}
            />
          </section>
        </div>
      </form>

      {/* Sales-agent quick-create — an agent not yet in the system shouldn't force
          leaving this form. Reuses the list page's create-only modal as-is. */}
      <AgentFormModal
        isOpen={isAgentModalOpen}
        onClose={() => setIsAgentModalOpen(false)}
        onCreated={(id) => {
          qc.invalidateQueries({ queryKey: ["sales-agents"] });
          setSalesAgentId(id);
        }}
      />
    </Modal>
  );
}
