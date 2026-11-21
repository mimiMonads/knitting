import { isDeepStrictEqual } from "node:util";

/** A repeatable nested object whose UTF-8 JSON has exactly the requested size. */
export const makeChannelObject = (bytes: number) => {
  const value = {
    id: 42,
    meta: { active: true, group: "ipc" },
    values: [1, 2, 3],
    text: "",
  };
  const overhead = Buffer.byteLength(JSON.stringify(value));
  if (bytes < overhead) {
    throw new RangeError(`object payload requires KC_BYTES >= ${overhead}`);
  }
  value.text = "a".repeat(bytes - overhead);
  return value;
};

export const validateChannelObject = (actual: unknown, expected: unknown) => {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error("invalid object echo");
  }
};
