import { Badge } from "@routeflow/ui/web";
import type { AppUser } from "@/lib/api/users";

export function RoleBadge({ role }: { role: AppUser["role"] }) {
  if (role === "TENANT_ADMIN") return <Badge variant="info" label="Admin" />;
  return (
    <Badge
      variant={role === "OPERATOR" ? "info" : "neutral"}
      label={role === "OPERATOR" ? "Operator" : "Driver"}
    />
  );
}
