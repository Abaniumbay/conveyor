import { expect } from "bun:test";

import { MEMORY_CAPTURE_FILE, MEMORY_CAPTURE_TARGET } from "../../src/isolation/container-launch";

/**
 * The command a rendered container argument list runs, from the words after the image reference. A Podman container runs it through the
 * memory-capture wrapper (`/bin/sh -c <script> sh <command...>`): the wrapper is checked, and the command it carries is returned. A Docker
 * container's tail is the command itself.
 */
export function commandOf(engine: "podman" | "docker", tail: readonly string[]): string[] {
  if (engine === "docker") return [...tail];
  expect(tail.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
  expect(tail[2]).toContain(`'${MEMORY_CAPTURE_TARGET}/${MEMORY_CAPTURE_FILE}'`);
  expect(tail[3]).toBe("sh");
  return tail.slice(4);
}
