#!/bin/sh
# SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
# SPDX-License-Identifier: Apache-2.0
#
# Starts EVerest's software-in-the-loop charger, with its OCPP 2.x module (which offers OCPP 2.1 and
# 2.0.1), against EVEREST_TARGET_URL (ADR 0024).
# Adapted from CitrineOS v2.1.0, apps/ocpp-server/everest/start.sh (Apache-2.0): the CSMS URL comes
# from the environment (here the gateway, not CitrineOS directly), only the OCPP 2.x configuration is
# kept, and the OCPP log server is dropped. Like the original, it keeps one EVSE and runs the PnC SIL config,
# whose car simulator also charges with a plain RFID token over IEC 61851.
set -u

: "${EVEREST_TARGET_URL:?the charger's CSMS URL}"

# Security profile 1 on both slots, as in CitrineOS's harness; the server CitrineOS opens on 8081 takes
# any station without credentials.
CONFIG="$(cat <<JSON
[{"configurationSlot": 1, "connectionData": {"messageTimeout": 30, "ocppCsmsUrl": "$EVEREST_TARGET_URL", "ocppInterface": "Wired0", "ocppTransport": "JSON", "ocppVersion": "OCPP201", "securityProfile": 1}}, {"configurationSlot": 2, "connectionData": {"messageTimeout": 30, "ocppCsmsUrl": "$EVEREST_TARGET_URL", "ocppInterface": "Wired0", "ocppTransport": "JSON", "ocppVersion": "OCPP201", "securityProfile": 2}}]
JSON
)"

# EVerest reads the network profile from two places; both are set.
if [ -f /tmp/config.json ]; then
  jq --argjson config "$CONFIG" '
    (.[] | select(.name == "InternalCtrlr") | .variables.NetworkConnectionProfiles.attributes.Actual) = $config
  ' /tmp/config.json > /tmp/config_csp.json && mv /tmp/config_csp.json /tmp/config.json
fi
STD=/ext/dist/share/everest/modules/OCPP201/component_config/standardized/InternalCtrlr.json
jq --argjson config "$CONFIG" '
  (.properties.NetworkConnectionProfiles.attributes[] | select(.type == "Actual") | .value) = $config
' "$STD" > /tmp/internal_ctrlr_csp.json || { echo 'csp: could not set the CSMS URL' >&2; exit 1; }
cat /tmp/internal_ctrlr_csp.json > "$STD"

# One EVSE with one connector.
rm -f /ext/dist/share/everest/modules/OCPP201/component_config/custom/EVSE_2.json \
  /ext/dist/share/everest/modules/OCPP201/component_config/custom/Connector_2_1.json

echo "csp: EVerest OCPP 2.x SIL -> $EVEREST_TARGET_URL"
ls /ext/build/run-scripts/ || true

# The image's own entrypoint prepares the environment and returns, as in the original.
/entrypoint.sh || true
exec sh /ext/build/run-scripts/run-sil-ocpp201-pnc.sh
