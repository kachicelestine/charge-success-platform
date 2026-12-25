#!/usr/bin/env bash
# The real-charger run (ADR 0024): EVerest → gateway → CitrineOS. Starts the stack, lets the driver
# (scenarios/src/cli/real-charger.ts) play every scenario, grade the pipeline's answers and check live
# equals replay, then prints every frame the charger and the CSMS exchanged. The driver writes the
# trace to .real-charger/trace.json. Docker only; run from the repo root. Exit code 0 means every
# scenario got its expected answer and live equals replay. Stop with:
#   docker compose -p csp-real-charger -f infra/compose/compose.yaml -f infra/compose/real-charger.yaml down -v
set -euo pipefail

COMPOSE=(docker compose -p csp-real-charger -f infra/compose/compose.yaml -f infra/compose/real-charger.yaml)

# Every image first: building one again during `run` gives it a new id (a fresh provenance
# attestation), and compose would then recreate the running services it depends on, restarting the
# gateway under the charger.
"${COMPOSE[@]}" --profile driver build gateway pipeline api real-charger
"${COMPOSE[@]}" up --detach --wait gateway pipeline api citrine everest-manager

# The driver runs as the image's unprivileged user and writes the trace here.
mkdir -p .real-charger && chmod a+rwx .real-charger
status=0
"${COMPOSE[@]}" run --rm --no-deps real-charger || status=$?

echo
echo "Every frame through the gateway (ingestion.frames, charger cp001):"
# For reading only: if it fails, the driver's verdict still decides the exit code.
"${COMPOSE[@]}" exec -T postgres psql -U csp -d csp -Atc \
  "SELECT seq, direction, raw FROM ingestion.frames WHERE charger_id = 'cp001' AND raw IS NOT NULL
   ORDER BY received_at, seq" || echo "warning: could not print the frames" >&2
exit "$status"
