# GridWise AI

GridWise compares feasible schedules for flexible equipment at Sri Lankan facilities. Water pumping remains the original research case. The prototype runs locally and uses two input profiles. The historical replay forecasts reported fossil generation share from official dispatch records. The simulated profile illustrates the emissions calculation.

## Run and demonstrate

Run `node server.mjs` with Node.js 22 and open [the local app](http://127.0.0.1:4173). In a Windows sandbox that restricts resolving parent directories, use `node --preserve-symlinks --preserve-symlinks-main server.mjs`.

- **Grid workspace** shows tomorrow's forecast and the current status of the live data sources.
- **Equipment planner** compares tomorrow's windows. Use the window CO₂ calculator with illustrative factors or factors appropriate to both windows. Add up to six tasks on one shared resource to schedule them without overlaps. Each task retains its energy requirement and usual start as the comparison baseline. The group planner considers the usual starts and only proposes changes supported by the available forecast policy. Conflicts that cannot be resolved under those conditions require review.
- **Methods & evidence** includes the latest available hourly generation by source, daily reservoir storage in GWh, and separate dated forecasting checks and CO₂ illustrations. A saved, labelled PUCSL snapshot supports the charts during interruptions. The saved snapshot never drives tomorrow's scheduling.

1. Choose Simulated carbon intensity and compare the default 25 kW pump operating for four hours. On that profile, the suggested window is 11:00–15:00 and the usual run starts at 17:00. Both use 100 kWh. The estimates are 32.75 and 70.00 kg CO₂ respectively.
2. Switch to PUCSL historical replay. The same job moves to 07:00–11:00. The forecast implies a reduction of 2.29 kWh of fossil-weighted electricity. Observed dispatch shares for that date imply an increase of 8.98 kWh for the same shift. Use this example to show why an operator needs forecast error information and a way to review the recommendation.
3. To demonstrate Gemini, paste your key after `GEMINI_API_KEY=` in the local `.env` file and restart the server. The optional `GEMINI_MODEL` setting defaults to `gemini-3.5-flash-lite`. Open **Describe the job with Gemini**, use the sample request, review the extracted constraints, and compare. Use synthetic prompts when demonstrating. [Gemini API key documentation](https://aistudio.google.com/docs/api-key) · [Structured output documentation](https://aistudio.google.com/docs/structured-output)

## Google Cloud deployment

Cloud Run runs the same Node.js server. On Cloud Run the app can use Vertex AI for Gemini with its attached service account. The team service stores equipment, approvals and completion records in a private Cloud Storage object. It rejects writes based on an outdated object generation. The existing Gemini API key and disk-backed Operations workflow continue to support local development.

Choose a billing-enabled project and sign in with `gcloud auth login` if needed. Use the project ID in each command. The deployer needs permissions to enable APIs, configure IAM and create the bucket, or a project administrator can handle setup before a Cloud Run deployer takes over. Grant the project's actual Cloud Build account `roles/run.builder` when required by the source build. [Cloud Run source deployment and permissions](https://docs.cloud.google.com/run/docs/deploying-source-code)

```powershell
$project = 'YOUR_PROJECT_ID'
$region = 'asia-south1'
$bucket = "$project-gridwise-operations"
$runtime = "gridwise-runtime@$project.iam.gserviceaccount.com"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com storage.googleapis.com aiplatform.googleapis.com --project $project
gcloud iam service-accounts create gridwise-runtime --project $project
gcloud storage buckets create "gs://$bucket" --project $project --location $region --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets add-iam-policy-binding "gs://$bucket" --member "serviceAccount:$runtime" --role roles/storage.objectUser
gcloud projects add-iam-policy-binding $project --member "serviceAccount:$runtime" --role roles/aiplatform.user --condition=None
gcloud run deploy gridwise --project $project --region $region --source . --service-account $runtime --no-allow-unauthenticated --min-instances 0 --max-instances 2 --set-env-vars "GRIDWISE_VERTEX_PROJECT=$project,GRIDWISE_OPERATIONS_BUCKET=$bucket"
```

Keep the Operations deployment private. For a reviewer URL without sign-in, deploy a separate `gridwise-demo` service with a dedicated service account that has Vertex AI access, with `GRIDWISE_PUBLIC_DEMO=1` and `GRIDWISE_VERTEX_PROJECT` set and no operations bucket binding. Public mode accepts editable equipment requests up to 1,200 characters. Each running instance admits six Vertex AI requests per rolling minute and 60 per rolling hour. Excess requests receive HTTP 429 with a Retry-After header. The public service keeps Operations routes private, and the manual planner remains available. Use the Cloud Run URL for reviewers after testing the public demo and checking project billing limits. [Cloud Run public access](https://docs.cloud.google.com/run/docs/authenticating/public) · [Vertex AI model endpoint](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-3-5-flash-lite) · [Cloud Storage write preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions)

The public service can optionally use a Gemini Developer API key from Secret Manager if Vertex AI returns an explicit billing-eligibility rejection. Set the runtime GEMINI_API_KEY secret reference only when that usage has been authorized. The same public request limits apply. Other Vertex errors remain visible to the user.

After deploying, verify that Gemini extracts the demo constraints through Vertex AI, check the live forecast and historical replays, and use a synthetic private Operations record to verify that Cloud Storage retains it across revisions. The source upload excludes local credentials, local Operations records and raw research files. Existing local Operations data is migrated only if you intentionally import it into the private bucket.

## Data and architecture

```text
PUCSL workbook → timestamp and coverage audit → hourly fossil shares → replay forecast
                                                                         ↓
User form or Gemini → validated constraints → schedule comparison ← chosen grid profile
                                                    ↓
                               same-energy impact estimate and operator review
```

- The raw December 2024 workbook and reproducible PowerShell extractor produce `data/fossil-share-dec-2024.json`. Inspect the interval coverage, generation categories and time convention in [the extractor](scripts/export-pucsl.ps1). There are 31 daily worksheets, 2,976 quarter-hour intervals, and 744 hourly values. In 776 intervals category sums differed from the reported total by more than 1 MW, with a maximum difference of 6 MW. The export divides summed coal and oil MW intervals by summed reported total MW intervals. Coverage of behind-the-meter generation and the timestamp convention beyond this workbook need confirmation. [PUCSL report series](https://www.pucsl.gov.lk/daily-generation-reports-2/)
- `forecast.mjs` ranks fixed baselines by MAE on December 17–23, evaluates them on December 24–30, and demonstrates December 31 separately. Each day uses only prior days' shares. The forecast assumes the preceding day is available at issue time; historical publication latency is unverified. Scores come from one month. Seasonal generalisation and live forecast accuracy remain unverified.
- `schedule.mjs` evaluates each feasible continuous whole-hour run. The forecast metric is electricity use weighted by the reported fossil fraction. In simulation the engine sums hourly kWh × g CO₂/kWh ÷ 1,000. Actual emissions avoided depend on marginal generation displaced. [GHG Protocol guidance](https://ghgprotocol.org/sites/default/files/standards_supporting/Guidelines%20for%20Grid-Connected%20Electricity%20Projects.pdf#page=8)
- `server.mjs` handles the local workflow and validates Gemini's structured constraints before returning them for operator review. The prototype accepts the operator's declared window as an input. Tank levels, water availability, and equipment state require operator verification.

| Baseline | Validation MAE | Test MAE | Test RMSE |
| --- | ---: | ---: | ---: |
| Previous day | 4.20 | 5.80 | 7.29 |
| Trailing week hourly mean | 5.19 | 9.73 | 11.30 |
| Previous week | 5.28 | 17.16 | 18.69 |

Errors are in percentage points of fossil share.

## Competition and team checks

The public competition page lists the submission template, demo video and code, due December 10 at 23:59 Sri Lanka time. It requires a working prototype with Google AI at its core and asks teams to list the AI tools they used. The six judging weights in the supplied brief are 25% impact and fit, 25% Google AI and technical depth, 20% originality, 15% prototype, 10% clarity and 5% responsible AI. Confirm those weights and the StoryDash reuse rule in the team portal or with organisers. This prototype was built from the brief and a separately retrieved dispatch report. [AI Kasthiram](https://hack.devfest.lk/)

| Owner | Check and evidence to return |
| --- | --- |
| Electricity and data | Audit adjacent report months for missing intervals, time conventions, generation boundaries and rooftop solar coverage. Return a source manifest and out-of-month coverage and scores. |
| Climate and modelling | Confirm access, issue times, overlapping archive dates and weather units before testing weather features against persistence. ERA5 can support retrospective research. WeatherNext requires access approval. [ERA5 hourly](https://developers.google.com/earth-engine/datasets/catalog/ECMWF/ERA5/HOURLY) · [WeatherNext access](https://developers.google.com/weathernext/guides/access-forecast) |
| Sustainability and users | Ask a facilities manager for actual pump kW, run length, safe water reserve, feasible hours and approval process. Evaluate realised scheduling outcomes across several days. Compare local reporting and carbon-aware schedulers before making an originality claim. [CEB planning documents](https://ceb.lk/publication-media/regulatory-documents/en/) · [Carbon Aware SDK](https://carbon-aware-sdk.greensoftware.foundation/docs/tutorial-extras/carbon-aware-library) |
| Google AI and demo | Test Gemini with a project key, verify valid, incomplete and ambiguous requests, and record the successful workflow with a review step. Confirm submission portal rules, report all AI tools used, and prepare the video and code. |

Initial discovery and data validation ran in parallel with Google AI and impact research. The audited data gated the forecast. The scheduler and simulated profile were developed independently. The local workflow and both calculations were smoke-tested. The live Gemini smoke test extracted all five demo constraints and the scheduler returned the expected 100 kWh comparison. An incomplete prompt was rejected. A facilities pilot and competition submission remain outstanding. With more data, first validate whether the forecast can reliably improve operating decisions. Add weather features only if they improve chronological evaluation. Consider storage after the flexible-load workflow demonstrates repeatable value.

## Follow-up decision backtest

Using the standard 100 kWh demo job on December 24–30, the selected previous-day model produced one shift that lowered observed fossil-weighted electricity, two that raised it, and four comparisons with no change. Across those seven days the mean observed proxy increased by 0.76 kWh per job relative to the usual schedule. This backtest supports collecting more data and evaluating scheduling outcomes alongside forecast MAE before operational use.

## Multi-month weather and reservoir backtest

The expanded experiment uses 236 valid PUCSL dispatch days from July 2024 through February 2025, 243 preceding-day ECMWF IFS runs via Open-Meteo, and 237 dated PUCSL reservoir storage readings. Weather inputs are hourly shortwave radiation and 100 m wind at Mannar and Hambantota sample coordinates. The model treats these locations as regional proxies. It averages the radiation intervals overlapping each local hour and uses wind at the local hour midpoint. Weather runs use the preceding day at 00:00 UTC as their initialization time. The archive labels the 2024 IFS runs as hindcasts, so exact operational availability remains unverified. Reservoir inputs use the latest available observation dated two to seven days before the target. Individual PDF sources and reading dates are retained in `data/raw/reservoir-levels.json`. The archive's public posting times are unverified. [PUCSL dispatch and daily reports](https://www.pucsl.gov.lk/daily-generation-reports-2/) · [Open-Meteo Single Runs](https://open-meteo.com/en/docs/single-runs-api)

Dispatch worksheets with duplicated or invalid dates or impossible fossil shares were excluded, with no fabricated rows. Requiring lag coverage and complete weather left 141 training days through November, 30 validation days in December and 52 held-out days from January 1 to February 24. Learned models use ridge regression. Features include hour, weekend, two-day dispatch and a trailing hourly mean using days two through eight, with weather and reservoir variants. The regularization penalty and minimum predicted benefit are chosen using validation-period observed decision regret. The current previous-day comparator uses a completed day retrospectively. A prior-evening operational decision may have access to only part of that day. Two-day persistence is the conservative comparison.

The test uses a four-hour, 25 kW job with a 07:00–21:00 operating window and a 17:00 usual start. All model recommendations are scored on the same observed dispatch. Negative values indicate lower fossil-weighted use compared with keeping the usual schedule. Each model's regret is the gap to the best feasible window determined using observed dispatch.

| Model | Test MAE (percentage points) | Mean observed change per job (kWh) | Improved / worsened days |
| --- | ---: | ---: | ---: |
| Current previous-day baseline | 4.86 | −0.31 | 13 / 13 |
| Two-day persistence | 5.85 | +0.15 | 12 / 14 |
| Previous day with validation threshold | 4.86 | −0.71 | 7 / 2 |
| Calendar and dispatch | 5.86 | −0.13 | 8 / 10 |
| Calendar, dispatch and weather | 5.57 | −0.40 | 6 / 1 |
| Calendar, dispatch, weather and storage | 6.36 | −0.44 | 12 / 9 |

Relative to the current baseline, the respective paired mean changes for weather and weather plus storage were −0.10 and −0.13 kWh per job. The approximate 95% weekly block bootstrap intervals were −0.96 to +0.71 and −0.97 to +0.62 kWh. The validation-threshold baseline gave the lowest average observed use, with a paired difference of −0.41 kWh and an interval of −1.14 to +0.28 kWh. The test period provides limited evidence of improvement. The weather-aware app mode is an experimental replay, and the existing baseline remains available. The threshold shown on the demo uses the simulated pump's validated policy and scales with total energy when inputs change. Other job profiles require their own evaluation.

Run `node scripts/backtest-weather.mjs` to regenerate `data/weather-backtest.json` from local inputs. The report contains date-level outcomes, weekly bootstrap intervals and example forecast arrays. Run `scripts/fetch-dispatch.ps1` and `scripts/fetch-weather.ps1` in PowerShell 7 to reproduce the dispatch and weather inputs. Use `node scripts/export-reservoir.mjs <pdfjs-dist-installation-path>` with PDF.js 4.10.38 to regenerate the reservoir readings from the saved official PDF index.

## Dashboard design and demo workflow

The local Node server serves the browser workspace, archived profiles and scheduling endpoints. **Overview** opens on the December PUCSL replay when available. Inspect an hour on the chart, then choose **Review schedule** to carry the active profile and comparison into **Energy optimiser**. Switch to simulation to demonstrate estimated CO₂. Expand **Describe the job with Gemini** to extract requirements, review the five fields, and explicitly compare. **Model insights** shows the baseline and the experimental weather backtest.

The UI uses a navy workspace, mint for modeled series and decisions, blue for observations, and amber for an observed adverse outcome. The chart also uses dashed versus solid strokes, a keyboard-accessible hour selector, explicit units and a data table. Schedule lanes have text labels and a shared day axis. The sidebar becomes a horizontal navigation group on small screens. [CAISO outlook](https://www.caiso.com/todays-outlook) · [NESO Carbon Intensity](https://carbonintensity.org.uk/) · [Grafana dashboard practices](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/best-practices/) · [WCAG 2.2](https://www.w3.org/TR/WCAG22/)

Browser presentation lives in index.html, dashboard.css and dashboard.mjs. The config request runs once per successful launch and can be retried after a failure. Dataset dates and SLST identify replay coverage. The date and model accompany the forecast, whose operational issue and source publication times are unverified. The baseline and observed traces cover the same target date. The API serves no operational feed or hourly prediction interval. The deterministic scheduler returns feasible alternatives when requested, while Gemini supplies editable inputs and the operator decides whether to apply a recommendation.

## Forecast and decision research check

The saved multi-month backtest reproduces from the checked-in data. On the same 52 held-out days, the previous-day forecast yielded 4.86 pp MAE with and without a validation-selected 4 kWh decision threshold for the 100 kWh job. The threshold moved mean observed fossil-weighted change from −0.31 to −0.71 kWh per job and reduced worsened days from 13 to 2. The paired 95% weekly block interval still crosses zero. The weather-only feature variant already uses a 4 kWh threshold, and the weather-plus-storage variant uses a validation-selected zero threshold. Weather improved MAE within the calendar-and-dispatch feature family, from 5.86 to 5.57 pp. Adding storage raised it to 6.36 pp, although average observed exposure fell slightly further on that same holdout.

Run the following exploratory check on the same frozen model predictions and thresholds. Thresholds scale by job energy. The four cases reuse the original 52 days, so the results are sensitivity evidence.

    node --preserve-symlinks --preserve-symlinks-main scripts/backtest-weather.mjs --sensitivity

| Pump case | Previous-day mean change (kWh/job) | Thresholded previous-day change (kWh/job) | Weather + storage change (kWh/job) |
| --- | ---: | ---: | ---: |
| Two hours, 07:00–21:00 eligible, 17:00 usual | −1.09 | −0.58 | −1.06 |
| Four hours, 07:00–21:00 eligible, 17:00 usual | −0.31 | −0.71 | −0.44 |
| Four hours, 14:00–21:00 eligible, 17:00 usual | +0.20 | 0.00 | +0.29 |
| Six hours, 07:00–21:00 eligible, 15:00 usual | −0.80 | −1.00 | −1.38 |

The narrower window reversed the sign of the unfiltered previous-day result. The thresholded policy kept the usual run every day in that case. The six-hour case changes the usual start as well as duration. All cases are synthetic jobs at 25 kW and use observed reported fossil share as an exposure proxy. Pumping remains a relevant pilot candidate where tank storage gives operators flexibility. Its advantage over other loads requires equivalent operator constraint data and a common decision benchmark.

The limited weather gains have several plausible explanations to test. Two regional wind and irradiance proxies may miss plant-level conditions. Lagged reservoir levels capture only one part of hydropower dispatch, which also depends on releases and operating constraints. The national fossil-share target also responds to demand, outages and thermal dispatch. The aligned dataset and weekly uncertainty intervals limit how precisely a small improvement can be estimated.

For the next evaluation, record source availability at a fixed decision cutoff and test the one-day, two-day and partial-day options the operator could actually obtain. PUCSL lists dated and monthly reports, but this archive does not establish the time a complete prior-day series was available. Freeze model selection and thresholds before a later, independent chronological test, and score forecast MAE, observed mean change, regret, harmful shift rate, and how often the policy abstains. [PUCSL dispatch archive](https://www.pucsl.gov.lk/daily-generation-reports-2/)

Earth Engine is a candidate for a separate catchment rainfall experiment. Verify upstream polygons and reservoir outlet locations, extract area-weighted rainfall and antecedent totals, record product release times and use only data available by the decision cutoff. Compare the incremental value against persistence and the existing weather feature set under identical splits and threshold selection. CHIRPS and IMERG offer precipitation products with different resolution and latency. Match the product to the decision horizon before testing it. Earth Engine would supply environmental inputs, and Gemini handles the competition prototype’s Google AI workflow. [Earth Engine CHIRPS catalog](https://developers.google.com/earth-engine/datasets/catalog/UCSB-CHC_CHIRPS_V3_DAILY_SAT) · [Earth Engine IMERG catalog](https://developers.google.com/earth-engine/datasets/catalog/NASA_GPM_L3_IMERG_V07)


## March 2025 decision-policy follow-up

Run the independent replay with:

    node --preserve-symlinks --preserve-symlinks-main scripts/backtest-weather.mjs --followup

The command creates data/research/forecast-followup.json and leaves the original backtest unchanged. March observations were added after the original July–February experiment. The follow-up trains on July–November, selects models and the disagreement policy on December, then refits the chosen regressions through December. January–February is reported for context. March remains outside model and threshold selection.

The official March workbook includes 18 date-labelled tabs and one undated sheet. The I1 date repeats 18 March, so the March extraction explicitly takes the date from the tab name. Every used tab passed the existing 96-interval and fossil-share checks. March 7–18 supplies the 12 aligned test days after applying the lag coverage rule. Source workbook SHA-256 is B3CB5FF89234E57C23009F64406D4E70568143EB4E07C296BC5982C84E7001D0. [Official March PUCSL file](https://www.pucsl.gov.lk/wp-content/uploads/2025/03/15-Minutes-Report-Mar-2025-_web-upload-2.xlsx)

    ./scripts/export-pucsl.ps1 -InputPath data/research/march-2025-pucsl.xlsx -OutputPath data/research/march-2025-dispatch.json -UseDatedTabNames -SkipInvalidDays

### Decision-time data

The evaluation declares an 18:00 SLST cutoff the evening before a run. A complete prior calendar day's dispatch extends past this cutoff; its persistence forecast is a retrospective comparator. The March workbook's embedded modification timestamp is 19 March 2025 at 06:07:07 UTC. This archived workbook version therefore could not supply any March 1–18 decision at that cutoff. The experiment assumes separate availability of older dispatch for the two-day and seven-day scenarios. No contemporaneous source release log establishes that assumption. The matched comparison on March 12–18 gives +1.19 kWh/job for calendar plus two-day dispatch, and no shifts for the seven-day model or calendar-only policy. Calendar-only uses the target day of week and local hour for the prediction; access to the historical training data by the intended rollout date must still be checked.

### What failed and what the new policy changes

| Strategy | March MAE (pp) | Mean observed change (kWh/job) | Shifted / worsened |
| --- | ---: | ---: | ---: |
| Previous-day retrospective comparator | 5.88 | +2.30 | 5 / 4 |
| Two-day persistence | 5.80 | +1.43 | 4 / 3 |
| Calendar + two-day dispatch | 6.56 | +0.70 | 1 / 1 |
| Calendar only | 20.18 | 0.00 | 0 / 0 |
| Cautious agreement | 5.80 | 0.00 | 0 / 0 |

The four harmful previous-day shifts underestimated fossil-weighted use in their selected windows by an average 8.53 kWh. On 14 March the chosen 11:00–15:00 run was predicted to save 0.89 kWh but cost 13.36 kWh more on observed dispatch. Midday coal rose from about 460 MW on 13 March to 812 MW on 14 March, while the observed generation mix also changed in the evening. On 10 March the predicted benefit was only 0.02 kWh before an observed increase of 1.30 kWh. Forecast ranking errors in individual operating windows can outweigh apparently reasonable daily MAE. These are dispatch observations and do not establish why generators were dispatched.

The cautious policy ranks feasible starts by the smaller predicted benefit across two-day persistence and the calendar-and-dispatch model. On December validation, thresholds of 0, 1, 2 and 4% of job kWh and always hold were screened for a maximum 10% harmful-day rate, then compared by mean observed regret. The selected floor is 4% (4 kWh of forecast fossil-weighted benefit per 100 kWh job). The app's **March 2025 · cautious scheduling replay** can recommend a common candidate, retain a feasible usual run or withhold a suggestion if the usual run is infeasible. The policy made four shifts with zero harmful days in the 52-day January–February comparator, then abstained on all 12 March days. This evidence shows the trade-off between exposure to harmful shifts and coverage, with no March savings.

### Other flexible loads

The four workloads below are equally sized synthetic 100 kWh jobs, modelled as single continuous blocks with a fixed usual start. Perfect hindsight is an opportunity ceiling under those inputs. Actual managed charging and thermal storage require different operational constraints.

| Workload | Feasible starts | Previous-day observed change (kWh/job) | Perfect-hindsight reduction (kWh/job) |
| --- | ---: | ---: | ---: |
| Campus water pumping | 11 | +2.30 | 0.60 |
| Depot EV charging during dwell | 9 | +2.30 | 0.60 |
| Storage water heating | 12 | +1.35 | 0.41 |
| Chilled-water storage charging | 9 | +1.07 | 1.40 |

The cautious policy held all four usual schedules in March. Chilled-water storage had the largest hindsight ceiling in this set. A pilot would need cooling demand, storage state, comfort constraints and charging efficiency. Depot charging requires arrival and departure times, charger limits, and minimum energy at dispatch. The current pumping demonstration remains grounded in the project's single-block scheduler. [U.S. DOE managed fleet charging](https://www.energy.gov/cmei/femp/managed-ev-charging-federal-fleets)

### Catchment extraction

The Earth Engine extractor in scripts/export-ee-rainfall.py selects HydroBASINS level-12 polygons upstream of the basins containing the Upper Kotmale and Victoria dam outlets. These are basin proxies at the dataset's resolution. Level 8 assigned both sites to one polygon, so it was unsuitable for distinguishing them. The Victoria proxy contains the Upper Kotmale proxy. The experiment uses their two spatial means and tests 7-day and 30-day antecedent rainfall windows at two assumed lags. The seven-day lag is exploratory. A separate as-of scenario assumes the final product becomes available on the 22nd of the following month, consistent with its typical release window. [UCSB CHIRPS release guidance](https://wiki.chc.ucsb.edu/CHIRPS_FAQ) Archive data does not establish the rainfall revision available on a historical decision date. [Earth Engine HydroBASINS level 12](https://developers.google.com/earth-engine/datasets/catalog/WWF_HydroSHEDS_v1_Basins_hybas_12) · [Earth Engine CHIRPS daily](https://developers.google.com/earth-engine/datasets/catalog/UCSB-CHG_CHIRPS_DAILY) · [Reservoir outlet coordinates](https://dl.lib.uom.lk/bitstreams/9ae92626-721a-4491-ab4e-2158c2e0a0d4/download#page=41)

    py -3.11 scripts/export-ee-rainfall.py --project YOUR_EARTH_ENGINE_PROJECT
    node --preserve-symlinks --preserve-symlinks-main scripts/backtest-weather.mjs --followup

The Earth Engine command uses the official Python client and an authenticated, Earth Engine-enabled Google Cloud project. The public-source extractor accepts the Asia level-12 HydroBASINS ZIP and obtains CHIRPS v2 polygon means through NASA SERVIR ClimateSERV. It simplifies the polygon outlines by 0.008°, checking that area changes by under 1%. The direct Earth Engine extractor uses its original polygons and pixel-area weighting. Keep source provenance attached when comparing their results.

Run the public-data extraction with Python packages pyshp and shapely:

    curl.exe -L https://data.hydrosheds.org/file/hydrobasins/standard/hybas_as_lev12_v1c.zip -o hybas_as_lev12_v1c.zip
    py -3.11 scripts/export-public-rainfall.py --basins hybas_as_lev12_v1c.zip
    node --preserve-symlinks --preserve-symlinks-main scripts/backtest-weather.mjs --followup

ClimateSERV returned 335 daily values for each proxy, with approximate geometry areas of 458 km² and 2,006 km². The matched ablation adds rainfall to the same calendar and two-day dispatch features, with a separate regularization choice fitted on December validation. Direct Earth Engine output is preferred by the script when available. [ClimateSERV API](https://climateserv2.servirglobal.net/develop-api)

| March match | MAE (pp) | Mean observed change (kWh/job) | Shifted / worsened |
| --- | ---: | ---: | ---: |
| Matched dispatch baseline | 6.56 | +0.70 | 1 / 1 |
| Add catchment rainfall at a seven-day lag | 6.09 | +0.70 | 1 / 1 |
| Add catchment rainfall with assumed monthly final release | 9.74 | 0.00 | 0 / 0 |

Seven-day rainfall improved March MAE while producing the same harmful shift. On the 52 January–February comparison days it raised MAE from 5.86 to 6.58 pp and produced the same observed scheduling result. The assumed monthly release removed the short-lag information and raised March MAE to 9.74 pp. That model shifted no March jobs. Rainfall remains an experimental feature and feeds no current app recommendation. ClimateSERV data represents a finalized archive, so the seven-day experiment does not demonstrate that the same values were observable at the decision cutoff.

The outlet-containing polygons can extend below the dams. Published drainage areas are about 310 km² for Upper Kotmale and 1,869 km² for Victoria, compared with the proxies' 458 km² and 2,006 km². The experiment tests spatial rainfall signals and does not establish exact reservoir inflows. [Upper Kotmale project reporting](https://archives.dailynews.lk/2011/10/25/news35.asp) · [Victoria catchment assessment](https://documents1.worldbank.org/curated/en/682851553764109359/pdf/Environmental-and-Social-Management-Framework.pdf#page=37)

### Earth Engine and decision-oriented forecasting

The direct Earth Engine and ClimateSERV extractions both use CHIRPS v2. The two methods differ in polygon simplification and spatial averaging. On the same 12 March dates, the seven-day rainfall variants scored 6.27 pp MAE for Earth Engine and 6.09 pp for ClimateSERV. Both made the same single harmful shift. Under the assumed monthly release schedule, they scored 8.25 and 9.74 pp respectively, and both kept the usual run every day. Earth Engine remains an experimental environmental intelligence input.

The follow-up report's decisionOriented section tests a model that predicts each feasible four-hour window's fossil-weighted electricity change relative to the 17:00 start. Its inputs are calendar terms and lagged dispatch from the assumed two-day feed. It evaluates the same 100 kWh job against an hourly forecast tuned using the same decision objective. The model penalty and minimum acceptable benefit are selected on December by minimising observed decision regret subject to at most 10% worsened days. The final regressions are refitted through December. January–February and March labels are held out of fitting and selection, although those periods were already examined in earlier experiments.

| Replay | Policy | Mean observed change (kWh/job) | Mean regret (kWh/job) | Shifted / worsened |
| --- | --- | ---: | ---: | ---: |
| Jan–Feb, 52 days | Decision-tuned hourly | −0.37 | 1.31 | 4 / 0 |
| Jan–Feb, 52 days | Direct window | −0.34 | 1.34 | 7 / 2 |
| March, 12 days | Decision-tuned hourly | 0.00 | 0.60 | 0 / 0 |
| March, 12 days | Direct window | 0.00 | 0.60 | 0 / 0 |

Regret measures the gap to the best feasible start determined using observed dispatch. The direct model tied in March and made more harmful shifts in January–February. This experiment does not support replacing the existing policy. A new locked evaluation period and evidence of data availability at the intended cutoff are needed before operational claims.

### Fresh-period publication-cutoff audit

The 25 November–8 December 2026 NSO actuals contain all 56 eligible quarter-hour readings for each of 14 days. The archive and a sample of the official PUCSL API exposed observation timestamps and dispatch values, with no row-level release time or earlier vintage for the required lagged inputs. The distributor's accessible snapshot was refreshed after these cutoffs. Consequently neither model was run with retrospective inputs. Holding the 17:00 schedule yielded 0.00 kWh/job of fossil-weighted change and zero harmful shifts. Observed hindsight found a feasible improvement of at least 4 kWh on 13 of 14 days. The mean gap was 13.62 kWh per job, or 190.68 kWh total. The gap is the cost of abstaining under these scoring assumptions and does not measure either model's accuracy or realisable savings.

The scorer in scripts/audit-fresh-cutoff.ps1 uses the NSO archive's source clock as interval-ending Sri Lanka time, matching the existing PUCSL convention. It excludes battery power from the generation denominator, preserves signed net wind and corrects negligible floating-point roundoff. The report records the source, input hash and per-day calculation. Retrieve the CSV from the documented API with the 31 dates 8 November through 8 December as a comma-separated report_date filter. [NSO quarter-hour archive](https://developing-country.org/data/electricity-generation-quarter-hourly) · [Archive API guide](https://developing-country.org/api) · [PUCSL dispatch dashboard](https://gendata.pucsl.gov.lk/generation-profile)

### Daily prospective study

The daily GridWise automation runs at 17:45 Sri Lanka time. It calls scripts/run-dispatch-study.ps1 and saves the raw NSO input response, capture clock and checksum before the 18:00 cutoff. Tomorrow's fixed hourly and direct-window models use two-day lag and at least five of the seven trailing profiles, covering the study's operating window. The first capture is used for the daily decision, and issuance after cutoff is excluded. Missing or late data produce a recorded abstention and the usual 17:00 fallback. Model code and training dispatch are fingerprinted after the first run. The daily run also scores pending prior decisions using the first complete actual outcome in the eligible window.

The prospective ledger in data/research/dispatch-study stores each recommendation separately from its eventual score. The summary gives paired results for all logged days, including fallback, and separately for days with both model outputs. Harmful shifts increase observed fossil-weighted kWh relative to the usual run. A missed opportunity is a hold when a feasible shift would have lowered observed use. The ledger also reports a 4 kWh materiality threshold and regret, the gap to the best feasible start in hindsight. Forecasts and outcome scores are separate from the retrospective report.

The assumption-based 25 November–8 December replay treats the necessary two-day and older NSO profiles as if they were available at cutoff. Both models shifted 13 of 14 jobs, worsened one, and held on one day with a missed improvement of at least 4 kWh. Mean observed change was −10.66 kWh/job for the hourly model and −10.57 for direct-window forecasting. Mean regret was 2.96 and 3.06 kWh/job respectively. These quantify performance under a declared availability assumption. Publication timestamps for those retrospective inputs remain unverified. The prospective pair is the stronger operational test, and outcomes from the prospective ledger are never used to retune the models.

## Tomorrow’s live data

Start the server, open **Energy optimiser**, set your pumping constraints, and select **Check tomorrow’s live data**. The server fetches the latest public data on request, with a two-minute cache. It uses the Sri Lanka calendar date and exposes the latest actual dispatch timestamp and the storage observation date so their age is visible.

- **Weather** comes from Open-Meteo’s ECMWF IFS forecast for Mannar and Hambantota. It shows peak hourly solar radiation and mean 100 m wind for tomorrow. The free non-commercial endpoint requires no key. [ECMWF forecast API](https://open-meteo.com/en/docs/ecmwf-api)
- **Grid** comes from the public PUCSL dashboard’s quarter-hour actual and day-ahead dispatch endpoints and its power plant metadata. The scheduler compares eligible hourly windows using the mean quarter-hour coal-and-oil share of reported planned generation, with battery power excluded. Plant metadata, numeric coverage, and all hours used for scoring are checked before recommending a change. [PUCSL grid dashboard](https://gendata.pucsl.gov.lk/home)
- **Reservoir storage** comes from the same dashboard’s daily storage endpoint. The app shows the publisher’s aggregate where available or sums all six named major reservoirs for the latest date with complete readings. These readings and the live weather forecast explain conditions, while the published dispatch plan supplies the scheduling signal.

If tomorrow’s plan is absent or lacks hours needed for the comparison, the app can use the experimental weather-aware fallback. It uses the ridge model trained on calendar, lagged dispatch, ECMWF weather, and reservoir storage, checked against the calendar-and-dispatch model. At inference it requires the exact two-day-lag profile and at least five usable days from lags two through eight, plus a complete reservoir observation at lag two through seven and all 24 hours of forecast weather. Actual grid rows use coal and oil divided by reported generation excluding battery power. When the source omits the final midnight interval, the last lagged hour can use its three earlier readings. Other incomplete hours make that lagged day ineligible.

The fallback shifts the run only if both models estimate a benefit greater than 4 kWh of fossil-weighted electricity per 100 kWh of equipment use. If the inputs or predicted benefit are insufficient, the app keeps the usual window when feasible or asks for operator review. On the January–February 2025 retrospective test, this exact policy shifted two of 52 runs, improved both and worsened none. Mean observed change was −0.21 kWh of fossil-weighted use per job. The short test and the differences between archived data and current feed coverage limit what this establishes about future decisions. The figures are generation-mix estimates. Confirm site conditions before rescheduling.

The regular backtest command regenerates both `data/weather-backtest.json` and `data/weather-model.json`. The live model uses the same feature transformations as the offline experiment. These public endpoints require no new credentials. The local Gemini key remains independent. For production use, confirm supported access, publication latency, allowable reuse and service limits with the providers.

## Corporate energy operations

Open **Operations** from the GridWise dashboard. The local prototype supports one organisation, a reusable activity library, recurring daily records, a constraint-checked planner, execution logging and a sustainability report. Record types distinguish operational activity from historical demonstration runs. Start a demonstration by saving the Transfer pump, Chilled water storage and Fixed ventilation templates. Generate a historical replay plan, review or edit a proposed start, approve it, record completion, then view the date-range report or download CSV. Save each template explicitly after review.

Activity definitions retain power or a measured reference, duration, recurring dates, equipment availability, flexibility, continuity, priority and an optional predecessor. A daily instance is keyed by record type, date and activity ID. It snapshots the original usual schedule and activity parameters. Repeated planning creates only missing instances. Edits and archiving affect future generation, while completed records and past baselines remain in the ledger. A serial write queue and revision check guard concurrent browser updates. The state is stored in data/operations-local.json for one running server process. Keep backups appropriate to the local deployment.

The planner tests whole-hour continuous windows using the existing two-forecast policy and energy-scaled benefit floor on the March replay date. It rejects shared-equipment overlaps, dependency violations and aggregate power-limit violations during approval. Forecast-only improvements are skipped when a candidate fails a constraint or either forecast's floor. Fixed and intermittent activities retain the usual run. The operational date path holds the usual schedule in the absence of a matching validated paired forecast. The existing single-job day-ahead planning view is still available in Energy Intelligence. [Carbon Aware SDK](https://carbon-aware-sdk.greensoftware.foundation/)

Observed evaluation uses completed energy at the actual start and a same-energy counterfactual at the frozen original start. The integral is approximated using constant load during each run, including when total run energy was metered. March and December replay observations come from the checked-in PUCSL archives. Other dates use the PUCSL actual-dispatch endpoint and its plant metadata, with incomplete windows left pending. The signed outcome is in fossil-weighted kWh. Holding a run does not establish a sustainability benefit.

The electricity inventory uses the Sri Lanka Sustainable Energy Authority's 2023 national average of 0.4242 kg CO₂/kWh as a dated reference, including where the tracked operation is from a later year. This is a CO₂ estimate for selected tracked electricity and does not model purchased-energy instruments, transmission adjustments, source-level fuel efficiency, hourly CO₂, lifecycle emissions or marginal avoided emissions. The annual average is independent of start hour. Reports keep forecast and observed fossil-weighted differences separate from this inventory. [Sri Lanka Energy Balance 2023, Table 9.1](https://www.energy.gov.lk/images/energy-balance/energy-balance-2023.pdf#page=116) · [GHG Protocol Scope 2](https://ghgprotocol.org/scope-2-guidance) · [Inventory and project accounting](https://ghgprotocol.org/blog/inventory-and-project-accounting)

The record can support evidence collection for sustainability reporting. CA Sri Lanka has a phased SLFRS S1 and S2 adoption roadmap. Project eligibility, validation, monitoring and verification are distinct steps under the Sri Lanka Carbon Crediting Scheme. The prototype establishes no tax treatment, credit eligibility or formal disclosure compliance. [CA Sri Lanka implementation roadmap](https://www.casrilanka.com/casl/index.php?Itemid=403&catid=1%3Ageneral-latest&id=4192%3Aca-sri-lanka-unveils-comprehensive-implementation-roadmap-for-sustainability-standards&lang=si&option=com_content&view=article) · [Sri Lanka Carbon Crediting Scheme](https://www.climatefund.lk/slccs.html)

Gemini extracts one explicitly described activity into an editable draft. Nothing is registered until the operator saves the validated form. In the report Gemini uses an optional set of qualitative flags. Electricity totals, adverse outcomes and the largest recorded activity come from deterministic ledger calculations. Reports support date filtering, grouping by activity, category, day, week, month and year, CSV export, and browser printing.

Validation covered desktop and 390 px mobile browser flows, multiple recurring templates, conflict rejection, retained fixed schedules, editable approvals, preserved original baselines, measured and estimated energy, positive and adverse retrospective outcomes, replay isolation, idempotent plan generation, server restart, and CSV totals. Live Gemini accepted a synthetic activity prompt and left missing values for review. The guarded corporate recommendation currently has a paired forecast for the March replay example. Operational scheduling can proceed with a usual-run plan and explicit operator approval while paired live recommendations remain unavailable.
