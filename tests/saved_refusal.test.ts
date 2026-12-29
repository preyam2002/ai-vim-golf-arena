import type { NextRequest } from "next/server";
import { expect, test } from "vitest";
import { POST } from "../src/app/api/stream/route";

test("a saved refusal is reported as an error, not replayed as an empty answer", async () => {
  const request = new Request("http://localhost/api/stream", {
    method: "POST",
    body: JSON.stringify({
      startText: "a",
      targetText: "b",
      challengeId: "9v00664f0099000000000275",
      modelId: "claude-fable-5-2",
    }),
  });
  const response = await POST(request as NextRequest);
  expect(response.status).toBe(502);
  expect((await response.json()).error).toContain("safety filter");
});
