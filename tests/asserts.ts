// tests/asserts.ts — zero-dependency assertion helpers shared by the unit and integration suites.
//
// Deliberately self-contained so the fast tier runs offline with nothing but this checkout and the installed
// packages. Each suite builds its own inline input strings.

export function assert(condition: unknown, what: string): void {
  if (!condition) throw new Error(`expected ${what}`);
}

export function assertEqual<T>(actual: T, expected: T, what: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `${what}: expected ${JSON.stringify(expected)}, got ${
        JSON.stringify(actual)
      }`,
    );
  }
}

export function assertIncludes(
  haystack: string,
  needle: string,
  what?: string,
): void {
  if (!haystack.includes(needle)) {
    throw new Error(
      `expected to find ${JSON.stringify(needle)}${what ? ` (${what})` : ""}`,
    );
  }
}

export function assertExcludes(
  haystack: string,
  needle: string,
  what?: string,
): void {
  if (haystack.includes(needle)) {
    throw new Error(
      `expected NOT to find ${JSON.stringify(needle)}${
        what ? ` (${what})` : ""
      }`,
    );
  }
}

export async function assertRejects(
  fn: () => Promise<unknown>,
  messagePart: string,
  what: string,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(messagePart)) {
      throw new Error(
        `${what}: expected the error to mention ${
          JSON.stringify(messagePart)
        }, got ${JSON.stringify(message)}`,
      );
    }
    return;
  }
  throw new Error(`${what}: expected it to reject, but it resolved`);
}
