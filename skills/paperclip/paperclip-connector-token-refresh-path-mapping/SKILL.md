---
name: paperclip-connector-token-refresh-path-mapping
description: Map the Mongo collections and operations touched by the connector token-refresh path so a bounded provider-identity write capability can be built and enforced.
---

# Paperclip Connector Token Refresh Path Mapping

## Overview
This skill documents the complete Mongo collection and operation path for connector token refresh operations, enabling bounded provider-identity write capability implementation.

## Core Path Analysis

### 1. Readiness Assessment
**Entry Point**: `connector_readiness()` in `connector_kernel.py:1581`
- Checks token refresh readiness status via `connector_metering()`
- Filters for token refresh events in metering records
- Determines if tokens need refreshing based on `lastTokenRefreshAt` timestamp

### 2. Provider Account State
**Location**: `connector_kernel.py:601-660` in `_connector_account_doc()`
- Retrieves provider account information via `provider_account_seed()`
- Handles connector-specific account configuration patterns
- Validates provider account existence and state

### 2. Token Refresh Execution
**Core Function**: `_refresh_connector_tokens()` in `connector_kernel.py:3852`
- Routes to connector-specific refresh functions:
  - `_hubspot_refresh_tokens()`
  - `_salesforce_refresh_tokens()`
  - `_google_refresh_tokens()`
  - `_microsoft_refresh_tokens()`
  - `_slack_refresh_tokens()`
  - `_qualified_refresh_tokens()`
- Updates provider account documents with refreshed token information

### 3. Provider Account Update
**Location**: `connector_kernel.py:676-735` in `_persist_connector_snapshot()`
- Updates `gtm_connectors` collection with refreshed status
- Preserves existing metadata and provider account bindings
- Uses upsert pattern to ensure atomic updates

### 4. Metering & Audit
**Location**: `connector_metering()` in `connector_kernel.py:1922`
- Tracks token refresh events in metering records
- Logs refresh outcomes through `_record_metering()`
- Provides audit trail for token refresh operations

## Provider Identity Integration

The token refresh path integrates provider identity through:
- `provider_account_seed()` builds provider account structures
- `provider_account_key` field identifies the specific identity context
- `provider_account_id` and `provider_account_key` fields enable bounded write capability
- All updates occur through scoped repository operations

## Bounded Write Capability Pattern
To implement bounded provider-identity write capability:

1. **Scope Enforcement**: Use `connector_metering()` to verify token refresh eligibility
2. **Identity Binding**: Ensure provider account context remains bound throughout refresh
3. **Audit Trail**: Document refresh operations through metering records
4. **Atomic Updates**: Use upsert operations on `gtm_connectors` collection
5. **State Validation**: Verify readiness status before proceeding with refresh

## Implementation Guidance
- Implement write capability through `connector_metering()` verification
- Use `_persist_connector_snapshot()` for atomic provider account updates
- Maintain bounded scope via existing readiness checks
- Preserve existing audit mechanisms and metering patterns
- Follow established provider account update patterns in `connector_kernel.py`