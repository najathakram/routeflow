import { OperatorPermissionGroup } from "@prisma/client";

/**
 * SA-1050 A-5: the groups an account starts without when it becomes an OPERATOR (owner 2026-10-20, "off by
 * default"). `updateUser` stamps the list (`operatorEntryStamp`) on a driver or customer moved to OPERATOR. For
 * BAD_DEBT the column default stamps it on a NEW account and the data folder stamped the operators that already
 * existed. One API literal,
 * pinned equal to the OFF set of `GROUP_INTRODUCED` in `permission-groups-contract.spec.ts`: the next OFF group is one
 * registry row and one entry here.
 */
export const OPERATOR_DEFAULT_DENIED_GROUPS: readonly OperatorPermissionGroup[] = [
  OperatorPermissionGroup.BAD_DEBT,
  // W-1469 H-4a, decision recorded (lead, R-554 + R-559, 11-30): PAYMENT_SPLIT is a money group, and a new money group
  // defaults to DENY. No stamp keeps it off: a stamp only reaches a row entering OPERATOR, and the column default
  // still reads [BAD_DEBT] (a new enum value cannot be used in the folder that adds it). The default is applied where
  // the group is checked (OPERATOR_GRANT_REQUIRED_GROUPS below), and `operatorEntryStamp` never stamps it.
  OperatorPermissionGroup.PAYMENT_SPLIT,
];

/**
 * Groups an OPERATOR holds only on an explicit grant record: no record = denied, for every operator, whatever its
 * deny list says (an existing operator's empty list never grants it). Applied at the one check, `groupsFromDenied`
 * (`operator-permissions.service.ts`), which `effective`, `hasAny`, `mine` and `operatorDeniedGroups` all read
 * through. There is no grant record yet, so no operator holds these groups; A3 adds the record that grants
 * PAYMENT_SPLIT (an operator holding FINANCE plus that grant) and passes it to `groupsFromDenied`. Account admins
 * hold every group without a read, as before.
 */
export const OPERATOR_GRANT_REQUIRED_GROUPS: readonly OperatorPermissionGroup[] = [
  OperatorPermissionGroup.PAYMENT_SPLIT,
];

/**
 * What `updateUser` pushes onto the deny list of a row that ENTERS the OPERATOR role: the default-denied groups the row
 * does not deny yet, minus the grant-required ones. A grant-required group is never stamped: the check already denies
 * it with no grant record, and a stamped entry would sit beside A3's grant record as a second answer. It also keeps
 * the value off every row, so a client generated before the value existed can never read it. An empty answer writes
 * neither the list nor the version.
 */
export function operatorEntryStamp(
  deniedNow: readonly OperatorPermissionGroup[],
): OperatorPermissionGroup[] {
  return OPERATOR_DEFAULT_DENIED_GROUPS.filter(
    (g) => !OPERATOR_GRANT_REQUIRED_GROUPS.includes(g) && !deniedNow.includes(g),
  );
}
