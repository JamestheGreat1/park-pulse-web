# ParkPulse improvement review

**December 12, 2026 · PWA 2.1.6 and Worker 2.0.5 · Approved for main, Worker deployment separate**

The baseline was `JamestheGreat1/park-pulse-web` at `eeb670c`. The 95 tracked files covered the root PWA, shared park catalog, Worker and D1 schema, scripts, workflows, documentation, tests, icons, and the isolated 2.1 preview and RC snapshots. The two historical apps were tested for isolation and left intact. The native iOS project and the separate marketing site are outside this repository.

## Findings and changes

| Area | Finding | Change |
| --- | --- | --- |
| First launch | The service worker claimed a new page and immediately reloaded it, repeating the park requests. | A first install keeps the current page. An accepted upgrade still reloads the PWA. The cached manifest now matches its versioned URL. |
| Park refresh | A successful response for another park could advance the selected park's check time. A second request for the same parks could queue another round. | Save a check time per park, retain older snapshot compatibility, ignore overlapping requests for active parks, and queue only missing destinations. Recheck on return if the selected park is due. |
| Display | The expiration choice crowded its label on a 320 px phone. A lone desktop watch used half a row. Search focus could leave recommendations behind the live list. | Stack duration controls on compact screens, use the full row for one watch, and update the dashboard while keeping search input focused. Missing waits stay unknown. |
| Time and history | Daylight-saving changes could shift the 3 am park-day boundary by an hour. Dense charts could create a circle for every observation. | Correct the UTC offset at the target time. Draw the full line and all gaps, retaining isolated points while avoiding thousands of overlapping chart nodes. |
| Alerts | A quiet browser checked the server key twice and uploaded unchanged rules every minute. A late result could change a replacement queue row. | Reuse the subscription, check locally each active minute and reconcile every 15 minutes, on changes or after failures. Guard writes with creation time and lease. Serialize disablement with pending writes and verify the server's saved count, including all 101 rides. |
| Storage | Unreadable storage could prevent launch or allow an empty watch list to replace server state. | Keep browsing available, show a warning and suspend watch writes when storage is unusable. Share watch changes between tabs. |
| Worker reads | The park endpoint queried unrelated baselines and always read stored fallback rides. Missing baselines could pull a month of samples into memory. | Use the existing ride and time indexes, skip unnecessary fallback reads, and narrow historical comparisons to indexed local-time windows. Retain an exact local-minute check through daylight-saving transitions. |
| Backend safeguards | Device changes and tests needed consistent validation. Production and staging differed. | Bound JSON, check supplied browser origins, restrict push destinations, validate the device key, and require matching stored keys for edits, tests and removal. Atomically reserve the one-minute test cooldown. Keep notification clicks inside the app. Bound outbound calls and reject redirects. |
| Operations | A recent empty cron run could look healthy. The Windows helper could change VAPID identity on a fresh checkout. The dependency tree and historical release checks could drift. | Report empty checks as unavailable. Reuse deployed secrets. Limit helper Git commits to configuration files. Add a lockfile, local Worker runtime tests and version-aware release checks. |

## Evidence

The initial Node run passed 137 of 138 tests. The remaining test compared current dashboard code byte-for-byte with a pre-handoff preview. The initial browser suite also expected the regular-hours row with the corresponding option off. The updated checks exercise both preference states and the paused and active handoff states. The historical comparison remains for unchanged parts of the dashboard.

| Measurement | Before | Candidate |
| --- | ---: | ---: |
| Requests for the selected park on first launch | 2 | 1 |
| Public push key requests through three simulated minute checks | 9 | 1 |
| Watch uploads in the same run | 4 | 1 |
| Node tests passing | 137 of 138 | 151 of 151 |

Request counts came from a fresh Chromium profile with an existing simulated device subscription and intercepted API requests. They measure one controlled run, not a fleet-wide reduction. The history test seeded 8,640 readings at five-minute intervals for each trial. The indexed fallback returned fewer than 1,200 candidates per trial and matched the full scan's comparable count and median in March, November and December. No production CPU or D1 billing claim is implied.

### Verification

- Ran the complete Node suite against the real Worker module, in-memory SQLite, simulated providers and the repository schema. Exercised threshold crossings, reopenings, temporary failure and recovery, stale and expired jobs, lease races, key mismatch, request validation, cooldown, removal, admin checks, empty runs, and storage failures.
- Ran Chromium browser tests for the main app, simulated subscription changes, generated staging app, installed 2.1.5 to 2.1.6 update, historical preview and RC. Checked cached launch, ride links, retained watches and favorites, search, settings, keyboard dismissal, both resorts, event handoffs and partial outages.
- Checked 320, 390, 430, 768, 1023, 1024, 1280, 1440 and 1920 px widths. Inspected Explore, Watching, Resorts, Settings and ride details with saved snapshots of the public park responses. Repeated the geometry check after fixing the duration row. These are emulated viewports.
- Ran Wrangler dry runs for the production configuration and an isolated staging build with a placeholder D1 ID. Ran the bundled production-configured code in local Workerd with simulated push and local D1. This caught an unsupported redirect option missed by Node. The corrected implementation uses manual redirect handling and treats non-success statuses as failures.
- Checked staging backfill and push setup in check-only mode. Checked Bash syntax and parsed the workflow YAML. The locked Worker dependency audit reported zero known advisories on this run. The Windows helper was reviewed statically.

### Read-only production observations

At approximately 6:54 am Boise time on December 12, the production Worker reported version 2.0.4, a running alert engine, 101 checkpoint rides and zero failed or pending deliveries in its last cycle. All six public feeds returned the expected counts, with no stale or missing flags at that sample. Magic Kingdom had 21 rides, EPCOT 11, Hollywood Studios 9, Animal Kingdom 6, Disneyland 35 and DCA 19.

The history sampler was collecting all 101 rides. The baseline service reported 99 ready and two without standby history, Tiana's Bayou Adventure and Guardians of the Galaxy – Mission: BREAKOUT! Local sample comparisons can still be available on the details sheet. The missing upstream records cannot be restored by a frontend change.

## Remaining limits and release checks

- No release, production mutation, live notification, secret rotation or remote schema operation was performed. No new secret or migration is required for this patch.
- A provider's acceptance cannot confirm arrival on an iPhone or Apple Watch. Verify the updated Home Screen app, one explicit test, an actual watched transition with the app closed, a notification tap, and offline relaunch on an opted-in device. Recheck Safari safe areas, Android and real-device motion.
- The scheduler checks every five minutes, processes up to six pending jobs per run, and expires alerts after 20 minutes. Bursts and repeated provider failures can delay or exhaust retries. Provider acceptance and database acknowledgment are separate operations, so a duplicate is still possible after a persistence failure. The insertion guard remains 200 transitions per tick.
- Registration supports Apple Web Push, Google FCM, Mozilla and Microsoft WNS. Other push gateways need a reviewed host addition. Browser origin checks supplement device-key matching. The app has no account identity or per-IP registration quota. Capacity and abuse controls should be reviewed against actual traffic before broad distribution.
- Deploy the Worker separately after the PWA is published. The new client includes both the old endpoint and the matching subscription on removal. Older clients still turn off their browser subscription but cannot remove their server row by endpoint alone once the new Worker is active. Update installed clients and check the next scheduled cycle and the next hourly maintenance run.
- Confirm Worker version, checkpoint recency, delivery counts and all six feeds. During a rollback, preserve D1 and the VAPID key pair. Publish any frontend rollback under a fresh cache version so installed PWAs can adopt it.

See [QA](../QA.md) for repeatable commands.
