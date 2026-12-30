import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";

import { config } from "../middleware";

// The login redirect must cover every page but leave the icon files alone: a
// logged-out browser (and iOS, which sends no cookies) has to be able to load them.
const gated = (url: string) =>
  unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });

describe("middleware matcher", () => {
  it.each(["/icon.svg", "/icon.svg?abc123", "/apple-icon.png", "/apple-icon.png?abc123"])(
    "lets %s load without a session",
    (url) => expect(gated(url)).toBe(false),
  );

  it.each([
    "/",
    "/calendar",
    "/users",
    "/reservations/new",
    "/icon",
    "/icon.svg/users",
    "/apple-icon.png/users",
    "/users/icon.svg",
    "/iconXsvg",
  ])("still gates %s", (url) => expect(gated(url)).toBe(true));
});
