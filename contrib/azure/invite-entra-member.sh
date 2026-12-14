#!/usr/bin/env bash
# Optional Azure Entra ID helper: invite a Microsoft Account (MSA) via B2B
# and assign them to an Orange Hub Enterprise App allowlist.
#
# Required environment variables:
#   ENTRA_SP_ID  — Service Principal object ID (UUID) of your Entra Enterprise App
#   APP_URL      — Canonical HTTPS origin of your Orange Hub deployment
#
# Usage:
#   ENTRA_SP_ID="<uuid>" APP_URL="https://hub.example.com" \
#     ./contrib/azure/invite-entra-member.sh member@example.com "Member Name"
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: ENTRA_SP_ID=<uuid> APP_URL=https://hub.example.com $0 <email> [display_name]" >&2
  exit 1
fi

EMAIL="$1"
DISPLAY_NAME="${2:-${EMAIL%%@*}}"
SP_ID="${ENTRA_SP_ID:?ENTRA_SP_ID environment variable is required}"
REDIRECT_URL="${APP_URL:?APP_URL environment variable is required}"

echo "1. Sending Entra ID B2B invitation to ${EMAIL} ..."
USER_ID=$(az rest --method POST \
  --url "https://graph.microsoft.com/v1.0/invitations" \
  --headers "Content-Type=application/json" \
  --body "{\"invitedUserEmailAddress\":\"${EMAIL}\",\"invitedUserDisplayName\":\"${DISPLAY_NAME}\",\"inviteRedirectUrl\":\"${REDIRECT_URL}\",\"sendInvitationMessage\":true}" \
  --query "invitedUser.id" -o tsv)

echo "2. Assigning user (${USER_ID}) to Orange Hub Enterprise App allowlist ..."
az rest --method POST \
  --url "https://graph.microsoft.com/v1.0/servicePrincipals/${SP_ID}/appRoleAssignedTo" \
  --headers "Content-Type=application/json" \
  --body "{\"principalId\":\"${USER_ID}\",\"resourceId\":\"${SP_ID}\",\"appRoleId\":\"00000000-0000-0000-0000-000000000000\"}" \
  -o none

echo "Done! ${EMAIL} is now assigned for Microsoft login."
