// W-1374 P-61d: the SystemConfig key of the business's list kit rollout map. The api's runtime copy
// of `@routeflow/types` list-kit-rollout.ts (api code does not value-import that package);
// settings.controller.list-kit-rollout.spec.ts pins the key equal to the shared one. The api only
// returns the raw stored string on GET /settings (`listKitRollout`); the one parser is the shared one.

export const LIST_KIT_ROLLOUT_CONFIG_KEY = "settings.listKitRollout";
