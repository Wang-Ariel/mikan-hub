#!/usr/bin/env bash
# Optional reference Azure CLI provisioning script for self-hosted Orange Hub.
# Run with your target Azure subscription active (`az account set -s <sub-id>`).
#
# Required environment variables:
#   DNS_LABEL  — globally unique Azure public IP DNS label
#   SA         — globally unique Storage Account name (3-24 lowercase alphanumeric chars)
#   SSH_PUB    — path to your SSH public key file
set -euo pipefail

RG="${RG:-rg-orange-hub}"
LOC="${LOC:-eastus}"
VM="${VM:-vm-orange-hub}"
DNS_LABEL="${DNS_LABEL:?DNS_LABEL is required (e.g. my-orange-hub)}"
SA="${SA:?SA is required (3-24 lowercase alphanumeric storage account name)}"
SSH_PUB="${SSH_PUB:?SSH_PUB is required (path to SSH public key)}"
ADMIN_USER="${ADMIN_USER:-azureuser}"

az group create -n "$RG" -l "$LOC"
az network public-ip create -g "$RG" -n "${VM}-ip" -l "$LOC" --sku Standard --allocation-method Static --zone 1 --dns-name "$DNS_LABEL"

az network nsg create -g "$RG" -n "${VM}-nsg" -l "$LOC"
az network nsg rule create -g "$RG" --nsg-name "${VM}-nsg" -n AllowSSH   --priority 1000 --protocol Tcp --destination-port-ranges 22  --access Allow --direction Inbound
az network nsg rule create -g "$RG" --nsg-name "${VM}-nsg" -n AllowHTTP  --priority 300  --protocol Tcp --destination-port-ranges 80  --access Allow --direction Inbound
az network nsg rule create -g "$RG" --nsg-name "${VM}-nsg" -n AllowHTTPS --priority 310  --protocol Tcp --destination-port-ranges 443 --access Allow --direction Inbound

az vm create \
  -g "$RG" -n "$VM" -l "$LOC" --zone 1 \
  --size Standard_B2ls_v2 \
  --image Ubuntu2404 \
  --os-disk-size-gb 64 \
  --storage-sku StandardSSD_LRS \
  --admin-username "$ADMIN_USER" \
  --ssh-key-values "$SSH_PUB" \
  --public-ip-address "${VM}-ip" \
  --nsg "${VM}-nsg"

PRINCIPAL_ID=$(az vm identity assign -g "$RG" -n "$VM" --query systemAssignedIdentity -o tsv)

az storage account create \
  -g "$RG" -n "$SA" -l "$LOC" \
  --sku Standard_LRS --kind StorageV2 --access-tier Cool \
  --allow-blob-public-access false --min-tls-version TLS1_2

SA_ID=$(az storage account show -g "$RG" -n "$SA" --query id -o tsv)
az role assignment create \
  --assignee-object-id "$PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$SA_ID"
