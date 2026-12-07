/** Id lists are probed in chunks so one statement never carries thousands of bind values. */
export const ID_CHUNK = 1000;
export const chunks = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / ID_CHUNK) }, (_, i) =>
    items.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK),
  );
