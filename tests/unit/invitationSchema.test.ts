import { describe, expect, it } from "vitest";

import { NotificationEnvelopeSchema, PvpInvitationChangedSchema } from "../../src/protocol/schemas.js";

describe("pvp.invitation.changed schema", () => {
  it("accepts invitation_id alone", () => {
    const parsed = PvpInvitationChangedSchema.safeParse({
      v: 1,
      type: "pvp.invitation.changed",
      event_id: "e1",
      sent_at: "2026-11-30T12:00:00.000Z",
      payload: { invitation_id: "11111111-1111-4111-8111-111111111111" },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts the Laravel status field on accept/decline/cancel", () => {
    const parsed = NotificationEnvelopeSchema.safeParse({
      v: 1,
      type: "pvp.invitation.changed",
      event_id: "e2",
      sent_at: "2026-11-30T12:00:00.000Z",
      target_user_id: 7,
      payload: {
        invitation_id: "11111111-1111-4111-8111-111111111111",
        status: "declined",
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects unknown payload fields", () => {
    const parsed = PvpInvitationChangedSchema.safeParse({
      v: 1,
      type: "pvp.invitation.changed",
      event_id: "e3",
      sent_at: "2026-11-30T12:00:00.000Z",
      payload: {
        invitation_id: "11111111-1111-4111-8111-111111111111",
        combat_secret: true,
      },
    });
    expect(parsed.success).toBe(false);
  });
});
