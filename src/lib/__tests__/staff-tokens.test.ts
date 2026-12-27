import test from "node:test";
import assert from "node:assert/strict";
import {
  KITCHEN_TOKEN_MAX_AGE_MS,
  STAFF_TOKEN_MAX_AGE_MS,
  signKitchenToken,
  signStaffToken,
  verifyKitchenToken,
  verifyStaffToken,
} from "@/lib/staff-tokens";

function withSecret(secret: string | undefined, fn: () => void) {
  const prev = process.env.STAFF_TOKEN_SECRET;
  if (secret === undefined) delete process.env.STAFF_TOKEN_SECRET;
  else process.env.STAFF_TOKEN_SECRET = secret;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.STAFF_TOKEN_SECRET;
    else process.env.STAFF_TOKEN_SECRET = prev;
  }
}

test("staff tokens fail closed when STAFF_TOKEN_SECRET is missing", () => {
  let validToken = "";
  withSecret("test-staff-secret-32-chars-minimum!", () => {
    validToken = signStaffToken("staff_123", 1_700_000_000_000);
  });

  withSecret(undefined, () => {
    assert.throws(() => signStaffToken("staff_123"), /STAFF_TOKEN_SECRET/);
    assert.equal(verifyStaffToken(validToken, 1_700_000_001_000), null);
  });

  withSecret("   ", () => {
    assert.equal(verifyStaffToken(validToken, 1_700_000_001_000), null);
  });
});

test("staff tokens verify within 30 days and expire after 30 days", () => {
  withSecret("test-staff-secret-32-chars-minimum!", () => {
    const t0 = 1_700_000_000_000;
    const token = signStaffToken("staff_abc", t0);

    assert.equal(verifyStaffToken(token, t0 + STAFF_TOKEN_MAX_AGE_MS - 1000), "staff_abc");
    assert.equal(verifyStaffToken(token, t0 + STAFF_TOKEN_MAX_AGE_MS), "staff_abc");
    assert.equal(verifyStaffToken(token, t0 + STAFF_TOKEN_MAX_AGE_MS + 1), null);
    // Reject tampered signature or staffId
    assert.equal(verifyStaffToken(token.replace("staff_abc", "staff_xyz"), t0 + 1000), null);
    // Reject legacy 3-part tokens (signed without domain prefix)
    assert.equal(verifyStaffToken("staff_abc|1700000000000|abcdef", t0 + 1000), null);
  });
});

test("kitchen tokens expire after 12 hours and invalidate immediately when kitchen PIN changes", () => {
  withSecret("test-staff-secret-32-chars-minimum!", () => {
    const t0 = 1_700_000_000_000;
    const token = signKitchenToken("hotel_1", "1234", t0);

    assert.equal(verifyKitchenToken(token, "hotel_1", "1234", t0 + 1000), true);
    assert.equal(verifyKitchenToken(token, "hotel_1", "1234", t0 + KITCHEN_TOKEN_MAX_AGE_MS), true);
    assert.equal(verifyKitchenToken(token, "hotel_1", "1234", t0 + KITCHEN_TOKEN_MAX_AGE_MS + 1), false);

    // Changing kitchen PIN immediately rejects old tokens
    assert.equal(verifyKitchenToken(token, "hotel_1", "5678", t0 + 1000), false);
    assert.equal(verifyKitchenToken(token, "hotel_1", null, t0 + 1000), false);

    // Wrong hotel ID rejected
    assert.equal(verifyKitchenToken(token, "hotel_2", "1234", t0 + 1000), false);
  });
});

test("staff and kitchen token types are strictly separated and cannot be substituted", () => {
  withSecret("test-staff-secret-32-chars-minimum!", () => {
    const t0 = 1_700_000_000_000;
    const staffToken = signStaffToken("hotel_1", t0);
    const kitchenToken = signKitchenToken("hotel_1", "1234", t0);

    assert.equal(verifyKitchenToken(staffToken, "hotel_1", "1234", t0 + 1000), false);
    assert.equal(verifyStaffToken(kitchenToken, t0 + 1000), null);
  });
});
