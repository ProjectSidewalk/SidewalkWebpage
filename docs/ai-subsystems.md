# AI subsystems in Project Sidewalk

Project Sidewalk's AI/CV work spans ~13 repos since 2018, plus a hosted inference service and a HuggingFace org. This
page maps what is **in production**, what each repo does, and which repos are historical (July 2026).

## The one-paragraph version

Two AI tasks reflect our finding that **validating a human label is much easier than labeling panoramas**:

1. **AI as a validator/tagger** (mature, ~55 cities): models check human labels and suggest tags.
   `sidewalk-validator-ai` and `sidewalk-tagger-ai` train them, `sidewalk-ai-api` serves them, and a nightly actor in
   this repo calls it for each city.
2. **AI as a labeler** (piloting): a detection model (RampNet) scans every GSV panorama in a city and submits curb-ramp
   labels from scratch, via `sidewalk-auto-labeler` and this repo's `/ai/submitLabelsOnPano`.

Plus a smaller third feature, **AI Guidance**: auditing tips from Google Gemini at audit-task start (Aug 2025).

## Production subsystems

### Subsystem A — AI validator / tagger

**What it does:** votes Agree, Disagree or Unsure on people's CurbRamp, NoCurbRamp, Obstacle, SurfaceProblem and
Crosswalk labels, and suggests tags for them.

**Flow:**
1. `GetAiValidationsActor` runs nightly at the time `app/actor/ScheduledJobs.scala` gives each city, and picks up to 800
   labels via `LabelTable.getLabelsToValidateWithAi` (GSV and Mapillary, per `PanoSource.aiLabelTypesBySource`; not yet
   assessed as their current type; prioritized). New GSV labels are also sent as they are placed; Mapillary ones wait
   for the nightly run, because the API reads their panos only from the scraped store. A retyped label is assessed again
   right away (`AiService.reassessAfterTypeChange`, #3671).
2. `AiService.callAiApi` POSTs `{label_type, panorama_id, x, y, city, coord_frame}` to
   `https://sidewalk-ai-api.cs.washington.edu/process` with the API key as a Bearer header, plus the pano's
   `camera_pitch` and `camera_roll` (degrees) when known and within ±30°, since the API gives a 400 beyond that. Human
   labels are sent as `level` (clicked in the gravity-levelled viewer), so the API uses pitch and roll to centre its
   crop on the click (#4784/#5788); AI-labeler labels are `rig` and skip that step (#5790). Mapillary labels are `rig`
   too, with no pose, since their clicks are already image pixels (#5852).
3. The response (result, estimated accuracy, per-tag scores, API version, and each model's id, training date and
   HuggingFace revision) is saved in `label_ai_assessment` with the type it judged, so retyping a label makes it stale
   (#3671). `AiVotePolicy` then decides whether it also becomes a `label_validation` by the `SidewalkAI` user, from the
   mode the city gives that label type and verdict (see **Vote modes** below). If the API says it can't fetch the
   panorama, a `label_ai_failure` row excludes the label for good. For Mapillary, that happens only if Mapillary clearly
   says the image is gone (`fetchFailureIsPermanent`); otherwise it is a failure like any other, since the pano may just
   not be scraped yet. Mapillary's usual answer for a deleted image isn't clear (`readMapillaryExistence`).
4. On any other failure the nightly job saves that row with `retryable` set, which only puts the label behind the ones
   not tried yet: retries get a tenth of the batch, plus any places left over, longest-ago failure first. An assessment
   deletes the row, whether or not it brings a vote. The job stops after 20 labels in a row for which the AI server
   seems down: no connection, a timeout, or a 502, 503 or 504 page from the Apache in front. Any other answer starts the
   count again, on purpose: 19 proxy errors, one 500 and 19 more don't stop it, since a server that answers at all is
   worth asking. The limit is that 20 labels in a row that each hang or kill the server end a night that could have gone
   on, so K of them at the front cost K/20 nights.
5. The run is recorded as failed when it assessed nothing, unless all that went wrong was labels that had failed before
   getting an error answer again, or fewer than 20 shut out for good. Labels shut out on such a failed night stay so: if
   an outage caused it, their `label_ai_failure` rows have to be deleted by hand. The status misreads two cases. A
   server that answers errors for everything reads as succeeded from the second night in a city with no new labels. A
   healthy one reads as failed on a night that assesses nothing and has an untried label that fails; on Mapillary that
   takes only a new label whose pano isn't scraped yet, on a night with nothing else to assess.
6. Shown in the *Humans vs AI* admin dashboard (`/admin/humans-vs-ai`) and by the AI icon
   (`frontend/js/common/aiLabelIndicator.js`) in Gallery, Validate and LabelMap. On Validate's marker, the icon's "AI
   can make mistakes" tooltip sits on the label card that the same hover opens (`LabelCardView`, #5359).

**Models:**
- *Validator* ([`sidewalk-validator-ai`](https://github.com/ProjectSidewalk/sidewalk-validator-ai)): DINOv2 fine-tuned
  per label type as a correct/incorrect classifier on user-agreement data, with **Depth Anything V2** depth-aware crops.
  Trained with SLURM on Hyak and published to the HF collection `project-sidewalk-validator-models`.
- *Tagger* ([`sidewalk-tagger-ai`](https://github.com/ProjectSidewalk/sidewalk-tagger-ai)): DINOv2 / CLIP multi-label
  classifiers over 640×640 label-centred crops, 33 tags (ASSETS'24). `analyze_thresholds.py` sets each tag's ADD/REMOVE
  thresholds for the most recall at precision ≥ 0.92 (Wilson lower bound ≥ 0.90), the same bar as
  `ai-validation-min-accuracy`, so keep the two equal.

**Vote modes** (#5832): `ai-validation-modes` in `cityparams.conf` gives each city, label type and verdict (`agree`,
`disagree`) one of four modes.

| Mode | Assessment saved | Vote cast |
|---|---|---|
| `vote` | yes | the verdict when accuracy ≥ `ai-validation-min-accuracy` (0.92 everywhere today); below it, Unsure, or no vote where `below-bar = nothing` |
| `unsure` | yes | Unsure, whatever the accuracy |
| `shadow` | yes | none |
| `off` | as `shadow`, unless the type has both verdicts off | none |

By default the AI votes Unsure whenever it isn't confident, for every type and city: Agree is `vote` with
`below-bar = unsure`, and Disagree is `unsure`. A lone Disagree hides a label (#5793), so `unsure` keeps the AI from
casting one even if the AI server starts reporting higher accuracies for its Disagrees; a spec fails if any city sets
`disagree = vote`. A city's block lists only what differs.

A type with both verdicts off isn't sent to the AI, except where `ai-tag-suggestions-enabled` is on, because one call
returns the verdict and the tags. For the same reason, with only one verdict off the type is still sent, and that
verdict acts like `shadow` whatever the other's mode. `ai-validation-enabled = false` overrides all of this: no votes,
and nothing scored except for tags. So a city that should only collect scores has it `true` with both verdicts in
`shadow`. A new mode affects labels assessed from then on; labels already assessed aren't sent again, so their votes,
or lack of one, stay as they are.

**Config:** per city in `cityparams.conf`, `ai-tag-suggestions-enabled`, `ai-validation-enabled`,
`ai-validation-modes` and `ai-validation-min-accuracy`; in `application.conf`, `ai-enabled`,
`sidewalk-ai-api-hostname` and `sidewalk-ai-api-key`, which must match the AI server's key, so change both at the same
time. Backend tests run with the AI off: see [Backend tests keep the AI
offline](testing-and-ci.md#backend-tests-keep-the-ai-offline).

**Deploying the AI server:** follow [How production is
deployed](https://github.com/ProjectSidewalk/sidewalk-ai-api#how-production-is-deployed) in its README; merging a PR
there deploys nothing on its own.

**DB:** `label_ai_assessment`, `label_ai_failure`, AI user `51b0b927-3c8a-45b2-93de-bd878d1e5cf4` (role `AI`), mission
type `aiValidation` (evolutions 281/282, 321/322; model revisions since 420; `retryable` since 444). The AI user's
per-schema rows (its `user_stat` row and one `aiValidation` mission per label type) came from 281 on older cities, and
come from `db/scripts/seed-city-rows.sql` on a city onboarded since (#5349, #6036).

### Subsystem B — AI-generated labels (RampNet + auto-labeler)

**What it does:** detects curb ramps in *every* GSV panorama inside a city polygon and submits them as new labels from
the `SidewalkAI` user, with no human involved until validation.

**Flow:**
1. [`sidewalk-auto-labeler`](https://github.com/ProjectSidewalk/sidewalk-auto-labeler) (`main.py`) finds every pano in a
   GeoJSON area, downloads each one (via `streetlevel`), runs `projectsidewalk/rampnet-model` (heatmap →
   `peak_local_max`, threshold 0.55), and writes one JSONL record per pano; `send_to_ps.py` converts these to pixel
   coords and POSTs them to `/ai/submitLabelsOnPano` (`AiController.submitAiLabel`).
2. `ExploreService.submitAiLabelData` computes lat/lng and POV, creates an AI mission and audit task, inserts real
   `label` rows under the AI user, and records provenance in `label_ai_info`. The pano's `copyright` is cut to the
   contributor's bare name (`ImageryAttribution.normalizeCopyright`): the labeler sends a whole `© name / Mapillary (CC
   BY-SA 4.0)` attribution, and the server builds the rest around the name itself (#5360).
3. The labels then go through human validation, which also feeds back into the model (roadmap:
   `sidewalk-auto-labeler/docs/design-review-2026-07.md`). A lone AI vote is one short of consensus
   (`docs/validation-queue.md`), so the crowd queue serves the label until a human agrees, and one that humans lean
   against goes to Expert Validate's triage queue.

**Resubmitting a pano (#5382).** A labeler re-run re-POSTs panos it already sent, so a submission with labels gets a
**409**, and nothing is written, when the AI user already has live labels of that `label_type` on the pano. The body
carries `pano_id`, `label_type` and `existing_label_count`. With `"overwrite": true` (default `false`) those labels are
soft-deleted instead, in the same transaction as the new inserts (`deleted_by` the AI user, `deleted_source =
'SidewalkAI'`; their points, AI info and validations stay, so an admin can restore them); with `labels: []` they're just
retired. The check is per label type, so another type's model neither trips it nor wipes them. Two simultaneous *first*
submissions of one pano could both pass; the labeler submits one at a time.

**Incomplete payloads get a 400 (#4808).** A label's lat/lng and POV come from the pano's `width`, `height`, `lat`,
`lng` and `camera_heading`, so a submission with labels that lacks any of them gets a 400 before anything is written;
they're optional with `labels: []`. A label whose nearest street has no live region is still a 500 (bad data, not a bad
request), and it rolls back the whole submission.

**City gate:** `submitAiLabel` only accepts cities whose `ai-label-submission-enabled` flag in `cityparams.conf` is
`true` (default **false**), so onboarding a city to AI labeling (e.g. Bend) means setting it. Submission also needs a
valid `INTERNAL_API_KEY` on that instance, and every submission is refused when the key is unset.

**Model** ([`RampNet`](https://github.com/ProjectSidewalk/RampNet), ICCV'25 workshop paper): ConvNeXtV2-Base with a
heatmap head, input 2048×4096, trained on ~214k panoramas auto-labeled from open-government curb-ramp data (NYC,
Portland, Bend); P=0.938 / R=0.935 on a 1k-pano hand-labeled gold set at the deployed threshold.

### Subsystem C — AI Guidance (Gemini)

**What it does:** at audit-task start, sends two GSV images of the street to Google Gemini (`gemini-2.5-flash-lite`) and
shows the user two lines of auditing tips for that street (added Aug 2025; model updated June 2026).

**Flow:** `AiGuidance.js` (Explore) → `POST /ai/analyzeScene` → `AiController.analyzeScene` → Gemini, only where
`GEMINI_API_KEY` is set. No PS-trained models, DB tables or validation loop. It's the only subsystem that sends GSV
imagery to a third party; A and B keep it on UW machines. The two images face along the street from each end; each end's
pano comes from the free metadata call and is dropped, not sent, if it's over 25 m away (#5464).

## What the public API says about AI

Every record the API serves says whether a person or the AI is behind it (#5056):

- **`/v3/api/rawLabels`:** `label_source` (with a `labelSource` filter), `ai_label.*` from `label_ai_info`, and
  `ai_assessment.*` from `label_ai_assessment` (per-tag scores only with `includeTagsConfidence=true`).
- **`/v3/api/labelClusters`:** `ai_label_count`, `human_label_count`, and `label_source` on each member label.
- **`/v3/api/validations`:** `validator_type`, plus the model from the assessment saved with an AI vote.
- **`/v3/api/userStats`:** `is_ai` on the AI's account.

A label is the AI's when an account with the AI role placed it, the rule Gallery and the Label Map filter on
(`LabelSource`, #6105; `FilteredTables.isAiUser` in raw SQL). A person's type change doesn't alter it. `ai_label` is
the label's `label_ai_info` row, which `submitAiLabelData` writes with the label; an AI label without one has `null`.

The totals split the same way (#6092): `/v3/api/aggregateStats` has `ai_labels` and `ai_validations` beside its
totals, and `/v3/api/overallStats` has `labels.count_from_ai` and `validations.ai`, all by the same rule.

`ai_assessment.validation_result` is the model's own answer, not its vote: the city's vote modes may turn it into an
Unsure or cast no vote at all.

The two AI joins add about a third to a whole-city `rawLabels` read, so a reader inside the site that ignores the AI
fields (the neighborhood reports) sets `RawLabelFiltersForApi.aiProvenance = false`.

## AI project timeline — every AI/CV repo in the org

Chronological by repo creation. Dates are repo-created → last substantive commit.
Status: ✅ **Active** · 🗄 **Archived** (read-only on GitHub; still public and citable —
historical repos were archived in July 2026 to make the active set obvious).

| Years | Repo | What it does / why it exists | Paper | Status |
|---|---|---|---|---|
| 2017– | [`sidewalk-panorama-tools`](https://github.com/ProjectSidewalk/sidewalk-panorama-tools) | GSV panorama download + label-crop scripts (`DownloadRunner`/`CropRunner`, adapted from @kotarohara's code) feeding the training repos. Downloader still in production use; "new version in the works". | — | ✅ Active |
| 2018 | [`Sidewalk_CV`](https://github.com/ProjectSidewalk/Sidewalk_CV) | First CV experiments: classical features (SIFT/HOG) + random forests/SVMs on label crops. Pre-deep-learning exploration. | — | 🗄 Archived (2026-07) |
| 2018–20 | [`sidewalk-cv-assets19`](https://github.com/ProjectSidewalk/sidewalk-cv-assets19) | First deep-learning work: ResNet on GSV crops, multimodal (image + geo features). Tackled **both tasks** — automatic validation of crowd labels *and* automatic labeling of panoramas — establishing that validation is the far easier problem. | [ASSETS'19 (Weld et al.)](https://doi.org/10.1145/3308561.3353798) | 🗄 Archived (2026-07) |
| 2019 | [`label-intersection-proximity`](https://github.com/ProjectSidewalk/label-intersection-proximity) | Supporting tool: distance from a label to the nearest OSM intersection — used as a geo feature in the CV work. | — | 🗄 Archived (2026-07) |
| 2019 | [`sidewalk-cv-tools`](https://github.com/ProjectSidewalk/sidewalk-cv-tools) | First attempt to package CV labeling + validation as reusable functions for production use. **Python 2.7**; superseded by `sidewalk-ai-api`. | — | 🗄 Archived (2026-07) |
| 2019 | [`cv-siamese-network`](https://github.com/ProjectSidewalk/cv-siamese-network) | Experiment: Siamese networks (+ SVM baseline) for sidewalk-feature detection. Exploratory dead end. | — | 🗄 Archived (2026-07) |
| 2021– | [`label-latlng-estimation`](https://github.com/ProjectSidewalk/label-latlng-estimation) | Fits and validates the estimator that places a label's real-world lat/lng from its position in the pano. Its 2026-08 refit is what production runs: a saturating-cotangent distance blend on the label's depression angle over a single camera height, calibrated against depth truth measured on current imagery (0.42 m median on held-out modern truth). Reported under `reports/` and transcribed into `PanoDataService.LatLngEstimation`. | — | ✅ Active |
| 2021–23 | [`sidewalk-cv-2021`](https://github.com/ProjectSidewalk/sidewalk-cv-2021) | Second-generation **automatic label validation** (better crop quality, multi-size crops, cross-city training), with labeling/segmentation experiments alongside (e.g. `citysurfaces/` surface classification). Direct ancestor of `sidewalk-validator-ai`. | [ASSETS'22 (Duan et al.)](https://doi.org/10.1145/3517428.3550381) | 🗄 Archived (2026-07) |
| 2023 | [`BusStopCV`](https://github.com/ProjectSidewalk/BusStopCV) | Sibling crowd+AI project: real-time in-browser CV assistant for labeling bus-stop features (seating, shelter, signage, trash cans). | [ASSETS'23 (Kulkarni et al.)](https://doi.org/10.1145/3597638.3614481) | 🗄 Archived (2026-07) |
| 2024– | [`sidewalk-tagger-ai`](https://github.com/ProjectSidewalk/sidewalk-tagger-ai) | Trains the **tagger** models: DINOv2/CLIP multi-label classifiers, 33 tag classes over label crops; per-tag deployment thresholds at precision ≥ 0.92. | ASSETS'24 (Liu, Wu, et al.) | ✅ Active |
| 2024– | [`sidewalk-ai-api`](https://github.com/ProjectSidewalk/sidewalk-ai-api) | **The serving layer**: Dockerized GPU API (`/process`) hosting the validator + tagger models from HuggingFace; called daily by SidewalkWebpage for ~55 cities. | — | ✅ Active |
| 2025 | [`gsv-location-extraction-analysis`](https://github.com/ProjectSidewalk/gsv-location-extraction-analysis) | Completed one-off study: GSV's `fromContainerPixelToLatLng` vs. the linear regression PS deployed at the time for label lat/lng (verdict: the regression was slightly better; both are beaten by the cotangent blend `label-latlng-estimation` fit in 2026). Conclusions and a decision-record banner in its README. | — | 🗄 Archived (2026-08) |
| 2025– | [`RampNet`](https://github.com/ProjectSidewalk/RampNet) | Trains the curb-ramp **detector** + auto-generates its 214k-pano dataset from open-gov data. ⚠ Tag an ICCV-paper-state release before changing (issue #2). | [ICCV'25 wksp (O'Meara et al.)](https://arxiv.org/abs/2508.09415) | ✅ Active |
| 2025– | [`sidewalk-auto-labeler`](https://github.com/ProjectSidewalk/sidewalk-auto-labeler) | Deploys RampNet at city scale: finds every pano in a polygon, runs detection, submits AI labels to PS. | — | ✅ Active |
| 2025– | [`sidewalk-validator-ai`](https://github.com/ProjectSidewalk/sidewalk-validator-ai) | Trains the **validator** models: DINOv2 binary correct/incorrect per label type, Depth-Anything-V2 depth-aware crops, agreement-based training labels. | — | ✅ Active |
| — | [`SidewalkWebpage`](https://github.com/ProjectSidewalk/SidewalkWebpage) | Production server: AI orchestration (daily validation actor), ingestion endpoints, DB tables, Humans-vs-AI dashboard, Gemini guidance. | — | ✅ Active |

(`SidewalkWebpageMTurk`, the 2017 MTurk experiment fork, is 🗄 already archived.)

Lineage: both of today's threads trace back to **sidewalk-cv-assets19 (2019)**, which
attempted validation *and* auto-labeling with one ResNet approach (after Sidewalk_CV's 2018
classical-CV exploration):

- **Validation/tagging thread** (the easier task — production first): cv-assets19 →
  sidewalk-cv-2021 (ASSETS'22) → validator-ai + tagger-ai + ai-api (in production, ~55
  cities).
- **Labeling/detection thread** (the harder task — human-level only in 2025): cv-assets19's
  auto-labeling experiments → cv-2021's segmentation side experiments → **RampNet**
  (ICCV'25) + auto-labeler (piloting).

`sidewalk-panorama-tools` has supplied imagery to both threads throughout;
`sidewalk-cv-tools` (2019) was an early attempt to package the ResNet-era work for
production, superseded by `sidewalk-ai-api`.

## Artifact flow

```
sidewalk-validator-ai ─┐ (HF: project-sidewalk-validator-models)
sidewalk-tagger-ai ────┤ (HF: sidewalk-tagger-ai-<type>)          RampNet
                       ▼                                             │ (HF: rampnet-model)
                sidewalk-ai-api  /process                            ▼
                       ▲                                   sidewalk-auto-labeler
                       │ daily actor (≤800 labels/city)              │ /ai/submitLabelsOnPano
                       ▼                                             ▼
   SidewalkWebpage: label_ai_assessment + label_validation   SidewalkWebpage: label + label_ai_info
                       └────────── human validations close the loop ─────────┘
```

## Known gaps (July 2026)

- Each pipeline fetches GSV imagery its own way (`streetlevel`, `sidewalk-panorama-tools`,
  RampNet's bespoke scraping, the ai-api's fetch/cache). Google changed these undocumented
  endpoints in June 2026 and broke consumers independently (see
  `sidewalk-auto-labeler/docs/design-review-2026-07.md` §3) — worth consolidating on one
  maintained fetch path.
- Model provenance (`model_id`, training date) is hardcoded in the auto-labeler rather than
  read from the HF model config.
- RampNet must get a tagged ICCV'25-state release before any code changes land
  (RampNet issue #2).
