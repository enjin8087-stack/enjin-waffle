---
name: read-past-session
description: >-
  Instantly restores the entire past conversation context, architecture specifications,
  bug fixes, speed optimizations, and build status from PAST_SESSION_STATE.md and CHAT_SESSION_HISTORY.md.
  Activate whenever the user says 'read past session', 'restore session', 'resume', or asks about past conversation history.
---

# Read Past Session Skill

When this skill is triggered by the user typing `read past session` or similar phrases:

1. **Read `PAST_SESSION_STATE.md`** located at the root of the workspace to load the complete technical snapshot.
2. If the user asks for historical messages or exact past reasoning, consult `CHAT_SESSION_HISTORY.md`.
3. Confirm to the user that the past session has been successfully restored, stating:
   - Current release APK status (`release/Nexus-Flow-v2.1-release.apk`)
   - Speed configuration (0ms Zero-RTT default matching laptop)
   - Invariants (0 REST load, 3-order processing cap, 1-minute pacer guard)
   - Bug fixes in place (Blank screen fixed, Handover fixed, loginOk fixed, Android speed optimized)
4. Await the user's next command immediately without asking them to re-explain anything.
