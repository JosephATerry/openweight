# Public CI/CD

GitHub is the canonical engineering repository: it contains the application,
tests, documentation, Docker configuration, and deployed Azure production
architecture.
The Hugging Face Space repository is a generated deployment artifact containing
only the files needed to run the recruiter demo. Development does not occur in
the Space repository. The intended GitHub repository is
`JosephATerry/openweight`; its deployment destination is the distinct Hugging
Face namespace `josephaterry/openweight`.

The workflows are active in the public GitHub repository. Deployment
authentication uses the repo-level Hugging Face Trusted Publisher configured
for this workflow; GitHub stores no Hugging Face deployment secret. The
workflows do not invoke GPT-OSS or require an inference credential.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request, every push to `main`,
and explicit manual dispatch. The workflow token has only `contents: read`.
External actions are pinned to immutable commit SHAs. The quality job uses
Python 3.12.11 and Node 22.23.2 to run:

- the model-free, non-holdout pytest selection;
- dependency consistency and vulnerability checks;
- the locked frontend install, TypeScript check, lint, Vitest suite, build,
  and npm audit;
- a secret scan over only the files tracked by this sanitized repository;
- deterministic Hugging Face Space export validation.

The public repository intentionally has no `data/evals/`, `data/training/`, or
`mlruns/` tree. CI nevertheless names the holdout test in pytest's explicit
ignore list so the safety boundary remains visible and fails closed if that
test is ever reintroduced accidentally. Offline environment settings and an
empty CUDA device selection prevent model downloads and GPU use.

After quality passes, the container job validates Compose, builds the
production image, and checks only non-inference endpoints in an isolated
API/PostgreSQL environment. Cleanup is scoped to the CI Compose project. It
does not query GPT-OSS, build an embedding index, or execute a governed write.
Terraform's source-level configuration checks remain in the model-free pytest
suite; CI never runs `terraform plan` or `terraform apply`.

## Continuous deployment

`.github/workflows/deploy-huggingface.yml` is triggered by completion of the
workflow named `CI`, but its deploy job runs only when all of these conditions
hold:

1. CI concluded successfully;
2. CI was triggered by a push, not a pull request or manual dispatch;
3. the triggering branch is `main`;
4. the triggering repository is this repository, not a fork;
5. the triggering commit is still the current `main` commit.

The deployment workflow does not consume artifacts or caches produced by
untrusted pull-request code. It checks out the exact successful main commit,
recreates the Space export from that trusted source, and synchronizes the
export to `josephaterry/openweight`. Deployment runs are serialized under one
`hugging-face-production` concurrency group; a newer main deployment cancels
an obsolete in-progress run.

The GitHub Environment `hugging-face-production` is the explicit deployment
boundary. Branch protection or required reviewers can be configured as
repository policy without storing a Hugging Face deployment credential in that
environment.

Deployment uses Hugging Face repo-level Trusted Publishing with these exact
identity claims:

```text
provider: GitHub Actions
repository: JosephATerry/openweight
ref: refs/heads/main
workflow: deploy-huggingface.yml
resource: spaces/josephaterry/openweight
```

The deployment job grants `contents: read` and `id-token: write`. During the
upload step, `HF_OIDC_RESOURCE=spaces/josephaterry/openweight` instructs
`huggingface_hub==1.27.0` to obtain a GitHub OIDC identity token, exchange it
with Hugging Face, and use the returned short-lived token directly for the
upload. Hugging Face verifies the repository, ref, and workflow claims against
the configured publisher. The resulting token is scoped to this Space and
expires after approximately one hour; it is not printed, stored, or exported by
the workflow.

The live Space's runtime `HF_TOKEN` remains a separate inference-only secret in
Hugging Face settings. It is never exposed to GitHub Actions. A repo-level
Trusted Publisher token writes only its configured repository and cannot call
Inference Providers.

## Deterministic Space export

`scripts/export_huggingface_space.py` constructs an export from a fixed
allowlist. It maps `deploy/huggingface/README.template.md` to the Space root
`README.md`, preserving the required Docker Space metadata, and includes only:

- `.dockerignore`, `Dockerfile`, and runtime Python requirements;
- the React source/build inputs;
- application Python source;
- the synthetic policy corpus under `data/policies/`;
- the portable policy index and metadata;
- the four explicit setup/migration/index scripts copied by the Dockerfile;
- the container health-check script.

The exporter never traverses `data/evals/` or `data/training/`. It rejects
symlinks, a nonempty output directory, unexpected output files, and any path
outside its allowlist. `.git`, GitHub workflows, tests, docs, local environments,
models, caches, MLflow data, generated frontend assets, browser output,
credentials, databases, Terraform state, and result artifacts do not enter the
Space export.

`scripts/deploy_huggingface_space.py` validates the export again, fixes the
destination to `josephaterry/openweight`, and gives the Space commit the source
GitHub SHA. `--delete '*'` makes the remote deployment tree match the current
allowlist rather than retaining stale files. The script has a token-free
`--dry-run` mode for command inspection.

Generate an export locally outside the repository:

```bash
python scripts/export_huggingface_space.py --output /tmp/openweight-space
python scripts/deploy_huggingface_space.py \
  --export-dir /tmp/openweight-space \
  --source-sha 0000000000000000000000000000000000000000 \
  --dry-run
```

These commands do not invoke model inference. A real upload occurs only when
`--dry-run` is omitted inside the matching GitHub Actions OIDC context with the
exact `HF_OIDC_RESOURCE` configured.

## Rollback and cost boundary

To redeploy or roll back, move `main` forward with a reviewed commit (a revert
commit for rollback) and let successful CI trigger a new deterministic Space
deployment. Do not edit the generated Space repository as the normal release
path.

CI/CD builds and uploads source but does not intentionally call GPT-OSS. It
does not change Hugging Face hardware, billing, inference-provider settings, or
the Space runtime secret. Runtime inference remains metered separately under
the Space's existing `HF_TOKEN` and account settings.

## Independent Azure deployment

`.github/workflows/deploy-azure.yml` is a second, independent CD target. Its
deployment gate is the environment-level, non-secret variable
`AZURE_DEPLOY_ENABLED`. GitHub exposes environment variables only after an
environment-bound job starts, so job eligibility uses only the trusted event
and repository context. The job's first step then requires the gate to be
exactly `true`; an absent or differently valued gate records a closed gate and
all checkout, Azure login, build, push, and deployment steps remain skipped.
Only enable the gate after the environment, federation, variables, and
foundation have been deliberately bootstrapped.

Once enabled, a successful push-triggered `CI` run on canonical `main` starts
the job; it rejects fork/PR workflow runs and rechecks that the tested SHA is
still current main. The `azure-production` GitHub Environment and matching
Terraform federated subject gate issuance of the short-lived Azure token.
Deployments are serialized and never cancel an in-progress production release.

The trust uses GitHub's immutable default subject shape
`repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<environment>`. For this
repository it is
`repo:JosephATerry@204825811/openweight@1363713223:environment:azure-production`.
The numeric IDs are public GitHub identifiers rather than credentials and must
match the repository configured for federation.

The Environment must define non-secret variables `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`,
`AZURE_CONTAINER_REGISTRY`, `AZURE_CONTAINER_APP`,
`AZURE_FRONTEND_STORAGE_ACCOUNT`, and `AZURE_FRONTEND_URL`. The last two come
from reviewed Terraform outputs and contain no credential. The optional
`AZURE_FRONTEND_VOICE_MODE` turns on [browser voice](voice.md) when set to
`browser`. No Azure client
secret, storage key, deployment token, registry password, database credential,
or HF token enters GitHub Actions.

The workflow builds the production image, pushes a source-SHA tag, captures the
ACR manifest digest from Buildx's trusted push metadata, and updates the single
Container App to the immutable `repository@sha256:...` reference. It waits for
the new revision, verifies the deployed digest, and calls only `/healthz` and
`/readyz`; neither endpoint makes a model request. The summary records the
previous ready revision so rollback is a deliberate reviewed revision
activation, not an automatic hidden mutation.

For registry publication, the CI identity intentionally relies only on its ACR
data-plane role. It derives the public-cloud login server from the protected
registry name, exchanges its short-lived Microsoft Entra token directly through
ACR's documented OAuth endpoint, and passes the resulting ephemeral refresh
token to Docker over standard input. It does not use `az acr show`,
`az acr login`, or repository catalog queries, all of which introduce registry
control-plane lookup requirements in Azure CLI. The token response and isolated
Docker configuration are removed on the runner, and no registry password,
admin user, client secret, or token enters repository configuration or workflow
output.

A manual `build_only` dispatch exists for the model-free migration image. It is
disabled until the separate environment-level, non-secret
`AZURE_BUILD_ENABLED` variable is exactly `true`; `AZURE_DEPLOY_ENABLED`
remains an independent gate for normal CI-driven releases. Manual event/input
eligibility starts the protected job, whose first step checks the build gate
before checkout or Azure login. Build-only defaults to
`OPENWEIGHT_PRELOAD_DEMO_EMBEDDINGS=false`, targets Linux/amd64, pushes the
source-SHA tag, records its immutable ACR digest, and then stops. An indexing
image requires the additional explicit `indexing_image=true` input; only that
flavor preloads the pinned public Qwen embedding model and publishes a distinct
`<source-sha>-indexing` tag. Automatic and ordinary build-only paths remain
model-free. Neither flavor can apply Terraform, start a Container Apps Job,
change the database, deploy an application, or bypass the later reviewed
lifecycle.

The separately explicit manual production release uses
`deploy_runtime=true` with `auth_only=false`, `build_only=false`, and
`indexing_image=false`. It requires both `AZURE_BUILD_ENABLED=true` and
`AZURE_DEPLOY_ENABLED=true`, verifies that the current-main SHA already has a
successful push-triggered `CI` run, then builds Linux/amd64 with the pinned Qwen
embedding model preloaded. The runtime tag is `<source-sha>-runtime`, while the
Container App update consumes only the immutable Buildx digest. Contradictory
manual modes fail closed. Automatic releases and all default inputs remain
model-free, and the manual runtime path does not run migration, indexing,
Terraform, or database commands.

After the backend revision passes liveness and readiness, the workflow builds
the independent React site with that backend's public API origin. It uploads
content-hashed `assets/` first and the no-cache `index.html` last to the
dedicated `$web` container. Upload authorization is the same short-lived
GitHub OIDC identity with `Storage Blob Data Contributor` scoped only to
`$web`; no storage account key or long-lived frontend deployment credential is
used. A failed publication leaves the previous index and immutable assets in
place rather than deleting the site.

A separate manual `auth_only` diagnostic job is bound to the same protected
`azure-production` Environment but does not consult or change either cloud
execution gate. It exchanges GitHub's OIDC token through the pinned Azure login
action, verifies the configured subscription and service-principal context,
refreshes that subscription through a read-only Azure Resource Manager query,
and checks the expected resource-group target name. It does not require broader
resource-group Reader access beyond the CI identity's registry-scoped role. The
job has no checkout, image build or push, ACR operation, Terraform, deployment,
Key Vault, or database step. Selecting both primary manual modes makes both
jobs ineligible; selecting `indexing_image` without `build_only` also performs
no Azure action.

Database migration and policy indexing use separately privileged, manually
triggered Container Apps Jobs and are never part of steady-state CD. Migration
receives the two database secrets; later indexing receives only the application
database secret. The Azure workflow does not upload
to Hugging Face, and the Hugging Face workflow does not authenticate to Azure.

## Local parity

Run the public CI-equivalent checks from a clean environment:

```bash
CUDA_VISIBLE_DEVICES='' HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
  PYTHONPATH=src .venv/bin/python -m pytest -q \
  --ignore=tests/test_policy_dataset_v3.py \
  --ignore=tests/test_muse_training_compatibility.py
.venv/bin/python -m pip check
cd frontend
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm audit --audit-level=high
cd ..
pip-audit --requirement requirements-container.txt --progress-spinner off \
  --ignore-vuln CVE-2026-145808  # `transformers serve` only; see ci.yml
git ls-files -z | xargs -0 detect-secrets-hook --baseline .secrets.baseline
docker compose config --quiet
git diff --check
```
