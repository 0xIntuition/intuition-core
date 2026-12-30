#!/usr/bin/env sh
set -eu

usage() {
	cat <<'USAGE'
Usage: scripts/smoke-index.sh

Boots the Docker Compose indexing profile against a small public Intuition
block window (testnet by default), waits for bounded ingestion to finish,
verifies events, projection checkpoints, and API-visible atoms, then tears the
stack down.

Environment:
  SMOKE_INDEX_PROJECT_NAME      Compose project name (default: intuition-core-smoke-index)
  API_URL                       API base URL (default: discovered from Compose)
  SMOKE_INDEX_TIMEOUT_SECONDS   Indexing/projection timeout (default: 240)
  SMOKE_BUILD=0                 Reuse existing Docker images instead of rebuilding
  INTUITION_RPC_URL, CHAIN_ID, MULTIVAULT_CONTRACT_ADDRESS,
  MULTIVAULT_START_BLOCK, MULTIVAULT_END_BLOCK
                                Window to index (default: the testnet window below)
  SMOKE_EXPECT_EVENT_COUNT      Optional exact canonical event count to wait for
                                (default: 201 for the default testnet window)
  SMOKE_EXPECT_ATOM_COUNT       Optional exact API atom count to wait for
                                (default: 50 for the default testnet window)
  SMOKE_EXPECT_CONTEXT_EVENT_COUNT
                                Optional exact AtomContextRegistered raw-event count
  KEEP_SMOKE_STACK=1            Leave containers and volumes running after the test

Default window: Intuition testnet (chain 13579), blocks 9030416 to 9030916,
201 events and 50 atoms.

Mainnet windows (chain 1155), with
  INTUITION_RPC_URL=https://rpc.intuition.systems/http CHAIN_ID=1155
  MULTIVAULT_CONTRACT_ADDRESS=0x6E35cF57A41fA15eA0EaE9C33e751b01A784Fe7e
  A  MULTIVAULT_START_BLOCK=1325    MULTIVAULT_END_BLOCK=1325    SMOKE_EXPECT_ATOM_COUNT=90
     36 ipfs:// atoms, 11 caip10: atoms, no triples
  B  MULTIVAULT_START_BLOCK=4988100 MULTIVAULT_END_BLOCK=4988200 SMOKE_EXPECT_ATOM_COUNT=61
     all ipfs://, 52 triples, creates the predicate "has type"
  C  MULTIVAULT_START_BLOCK=7909683 MULTIVAULT_END_BLOCK=7909700 SMOKE_EXPECT_ATOM_COUNT=24
     all ipfs://, 56 triples
With KEEP_SMOKE_STACK=1 the IPFS documents keep resolving after the script
exits; docs/run-your-own-node.md ("Mainnet smoke windows") has the checks.
USAGE
}

case "${1:-}" in
	-h | --help)
		usage
		exit 0
		;;
	"") ;;
	*)
		usage >&2
		exit 2
		;;
esac

PROJECT_NAME=${SMOKE_INDEX_PROJECT_NAME:-intuition-core-smoke-index}
API_URL=${API_URL:-}
TIMEOUT_SECONDS=${SMOKE_INDEX_TIMEOUT_SECONDS:-240}
EXPECTED_CONTEXT_EVENT_COUNT=${SMOKE_EXPECT_CONTEXT_EVENT_COUNT:-}
EXPECTED_EVENT_COUNT=${SMOKE_EXPECT_EVENT_COUNT:-}
EXPECTED_ATOM_COUNT=${SMOKE_EXPECT_ATOM_COUNT:-}

# Public, keyless Intuition testnet window used for deterministic smoke runs.
DEFAULT_INTUITION_RPC_URL=https://testnet.rpc.intuition.systems/http
DEFAULT_CHAIN_ID=13579
if command -v bun >/dev/null 2>&1; then
	DEFAULT_MULTIVAULT_CONTRACT_ADDRESS=$(bun -e "import { INTUITION_SEPOLIA } from './packages/contracts/src/addresses.ts'; console.log(INTUITION_SEPOLIA.MultiVault);" 2>/dev/null || printf '0xeBc49d356B7f64D888130D85CC6D17114a6843ec')
	DEFAULT_MULTIVAULT_START_BLOCK=$(bun -e "import { INTUITION_SEPOLIA } from './packages/contracts/src/addresses.ts'; console.log(INTUITION_SEPOLIA.deployBlock);" 2>/dev/null || printf '9030416')
else
	DEFAULT_MULTIVAULT_CONTRACT_ADDRESS=0xeBc49d356B7f64D888130D85CC6D17114a6843ec
	DEFAULT_MULTIVAULT_START_BLOCK=9030416
fi
DEFAULT_MULTIVAULT_END_BLOCK=9030916
DEFAULT_EVENT_COUNT=201
DEFAULT_ATOM_COUNT=50

INTUITION_RPC_URL=${INTUITION_RPC_URL:-$DEFAULT_INTUITION_RPC_URL}
CHAIN_ID=${CHAIN_ID:-$DEFAULT_CHAIN_ID}
MULTIVAULT_CONTRACT_ADDRESS=${MULTIVAULT_CONTRACT_ADDRESS:-$DEFAULT_MULTIVAULT_CONTRACT_ADDRESS}
MULTIVAULT_START_BLOCK=${MULTIVAULT_START_BLOCK:-$DEFAULT_MULTIVAULT_START_BLOCK}
MULTIVAULT_END_BLOCK=${MULTIVAULT_END_BLOCK:-$DEFAULT_MULTIVAULT_END_BLOCK}

WORK_DIR=$(mktemp -d)

compose() {
	API_HOST_PORT=${API_HOST_PORT:-0} \
		ATOM_SERVICES_HOST_PORT=${ATOM_SERVICES_HOST_PORT:-0} \
		POSTGRES_KG_HOST_PORT=${POSTGRES_KG_HOST_PORT:-0} \
		TIMESCALE_HOST_PORT=${TIMESCALE_HOST_PORT:-0} \
		REDIS_HOST_PORT=${REDIS_HOST_PORT:-0} \
		docker compose -p "$PROJECT_NAME" "$@"
}

cleanup() {
	status=$?
	trap - EXIT INT TERM
	rm -rf "$WORK_DIR"
	if [ "${KEEP_SMOKE_STACK:-0}" != "1" ]; then
		compose --profile indexing down -v --remove-orphans >/dev/null 2>&1 || true
	fi
	exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
	printf 'smoke-index: %s\n' "$*" >&2
	exit 1
}

need() {
	command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

validate_positive_integer() {
	name=$1
	value=$2
	case "$value" in
		"" | *[!0-9]*) fail "$name must be a positive integer" ;;
	esac
	[ "$value" -gt 0 ] || fail "$name must be greater than 0"
}

validate_non_negative_integer() {
	name=$1
	value=$2
	case "$value" in
		"" | *[!0-9]*) fail "$name must be a non-negative integer" ;;
	esac
}

json_get() {
	path=$1
	bun -e '
const path = process.argv[1].split(".");
const json = JSON.parse(await Bun.stdin.text());
let value = json;
for (const key of path) {
	value = value?.[key];
}
if (value === undefined || value === null) {
	process.exit(2);
}
console.log(typeof value === "object" ? JSON.stringify(value) : String(value));
' "$path"
}

json_file_get() {
	file=$1
	path=$2
	json_get "$path" < "$file"
}

api_get() {
	path=$1
	output=$2
	status=$(curl -sS -o "$output" -w "%{http_code}" "$API_URL$path") ||
		fail "GET $path failed"
	case "$status" in
		2*) ;;
		*) fail "GET $path returned HTTP $status: $(cat "$output")" ;;
	esac
}

timescale_sql() {
	sql=$1
	output=$(compose exec -T timescale psql -U intuition -d intuition_timescale -Atq -c "$sql") ||
		return 1
	printf '%s' "$output" | tr -d '[:space:]'
}

set_api_url_from_compose() {
	[ -z "$API_URL" ] || return 0
	address=$(compose port api 3000 | tail -n 1)
	[ -n "$address" ] || fail "could not discover API host port from Docker Compose"
	port=${address##*:}
	[ -n "$port" ] || fail "could not parse API host port from: $address"
	API_URL="http://127.0.0.1:$port"
}

using_default_window() {
	[ "$INTUITION_RPC_URL" = "$DEFAULT_INTUITION_RPC_URL" ] &&
		[ "$CHAIN_ID" = "$DEFAULT_CHAIN_ID" ] &&
		[ "$MULTIVAULT_CONTRACT_ADDRESS" = "$DEFAULT_MULTIVAULT_CONTRACT_ADDRESS" ] &&
		[ "$MULTIVAULT_START_BLOCK" = "$DEFAULT_MULTIVAULT_START_BLOCK" ] &&
		[ "$MULTIVAULT_END_BLOCK" = "$DEFAULT_MULTIVAULT_END_BLOCK" ]
}

wait_for_api() {
	printf 'Waiting for API health at %s' "$API_URL"
	elapsed=0
	while [ "$elapsed" -lt "$TIMEOUT_SECONDS" ]; do
		if curl -fsS "$API_URL/health" >/dev/null 2>&1; then
			printf '\n'
			return 0
		fi
		printf '.'
		sleep 2
		elapsed=$((elapsed + 2))
	done
	printf '\n'
	fail "API did not become healthy within ${TIMEOUT_SECONDS}s"
}

wait_for_indexer_exit() {
	printf 'Waiting for bounded indexer to finish'
	elapsed=0
	while [ "$elapsed" -lt "$TIMEOUT_SECONDS" ]; do
		container_id=$(compose ps -a -q indexer)
		[ -n "$container_id" ] || fail "indexer container was not created"
		state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$container_id")
		status=${state%% *}
		exit_code=${state##* }
		case "$status" in
			exited)
				printf '\n'
				[ "$exit_code" -eq 0 ] || fail "indexer exited with code $exit_code"
				return 0
				;;
		esac
		printf '.'
		sleep 5
		elapsed=$((elapsed + 5))
	done
	printf '\n'
	fail "indexer did not finish within ${TIMEOUT_SECONDS}s"
}

wait_for_projection_outputs() {
	stats_body=$WORK_DIR/stats.json
	printf 'Waiting for projection outputs'
	elapsed=0
	event_count=0
	max_sequence=0
	core_entities_target_sequence=0
	checkpoint_count=0
	core_entities_checkpoint=0
	range_outside_count=0
	atom_count=0
	while [ "$elapsed" -lt "$TIMEOUT_SECONDS" ]; do
		event_count=$(timescale_sql "SELECT count(*) FROM event_store WHERE is_canonical = true;" 2>/dev/null || printf '0')
		max_sequence=$(timescale_sql "SELECT coalesce(max(sequence_number), 0) FROM event_store WHERE is_canonical = true;" 2>/dev/null || printf '0')
		core_entities_target_sequence=$(timescale_sql "SELECT coalesce(max(sequence_number), 0) FROM event_store WHERE is_canonical = true AND event_type IN ('AtomCreated', 'TripleCreated');" 2>/dev/null || printf '0')
		checkpoint_count=$(timescale_sql "SELECT count(*) FROM projection_checkpoints WHERE last_sequence_number > 0;" 2>/dev/null || printf '0')
		core_entities_checkpoint=$(timescale_sql "SELECT coalesce(max(last_sequence_number), 0) FROM projection_checkpoints WHERE projection_name = 'core_entities';" 2>/dev/null || printf '0')
		range_outside_count=$(timescale_sql "SELECT count(*) FROM event_store WHERE is_canonical = true AND (block_number < $MULTIVAULT_START_BLOCK OR block_number > $MULTIVAULT_END_BLOCK);" 2>/dev/null || printf '0')
		if api_get /api/stats "$stats_body" 2>/dev/null; then
			atom_count=$(json_file_get "$stats_body" data.atoms)
		else
			atom_count=0
		fi
		if [ "$event_count" -gt 0 ] &&
			[ "$checkpoint_count" -gt 0 ] &&
			[ "$atom_count" -gt 0 ] &&
			[ "$range_outside_count" -eq 0 ] &&
			[ "$core_entities_target_sequence" -gt 0 ] &&
			[ "$core_entities_checkpoint" -ge "$core_entities_target_sequence" ]; then
			if { [ -z "$EXPECTED_EVENT_COUNT" ] || [ "$event_count" -eq "$EXPECTED_EVENT_COUNT" ]; } &&
				{ [ -z "$EXPECTED_ATOM_COUNT" ] || [ "$atom_count" -eq "$EXPECTED_ATOM_COUNT" ]; }; then
				printf '\n'
				return 0
			fi
		fi
		printf '.'
		sleep 5
		elapsed=$((elapsed + 5))
	done
	printf '\n'
	fail "expected complete projection outputs (events=${EXPECTED_EVENT_COUNT:-any} atoms=${EXPECTED_ATOM_COUNT:-any}); got events=$event_count max_sequence=$max_sequence core_entities_target_sequence=$core_entities_target_sequence checkpoints=$checkpoint_count core_entities_checkpoint=$core_entities_checkpoint range_outside=$range_outside_count atoms=$atom_count"
}

need bun
need curl
need docker
validate_positive_integer SMOKE_INDEX_TIMEOUT_SECONDS "$TIMEOUT_SECONDS"
validate_positive_integer CHAIN_ID "$CHAIN_ID"
validate_positive_integer MULTIVAULT_START_BLOCK "$MULTIVAULT_START_BLOCK"
validate_positive_integer MULTIVAULT_END_BLOCK "$MULTIVAULT_END_BLOCK"
if [ -n "$EXPECTED_CONTEXT_EVENT_COUNT" ]; then
	validate_non_negative_integer SMOKE_EXPECT_CONTEXT_EVENT_COUNT "$EXPECTED_CONTEXT_EVENT_COUNT"
fi
if [ -n "$EXPECTED_EVENT_COUNT" ]; then
	validate_positive_integer SMOKE_EXPECT_EVENT_COUNT "$EXPECTED_EVENT_COUNT"
elif using_default_window; then
	EXPECTED_EVENT_COUNT=$DEFAULT_EVENT_COUNT
fi
if [ -n "$EXPECTED_ATOM_COUNT" ]; then
	validate_positive_integer SMOKE_EXPECT_ATOM_COUNT "$EXPECTED_ATOM_COUNT"
elif using_default_window; then
	EXPECTED_ATOM_COUNT=$DEFAULT_ATOM_COUNT
fi

printf 'Starting Docker Compose project %s with indexing profile\n' "$PROJECT_NAME"
compose --profile indexing down -v --remove-orphans >/dev/null 2>&1 || true
if [ "${SMOKE_BUILD:-1}" = "0" ]; then
	INTUITION_RPC_URL=$INTUITION_RPC_URL \
		CHAIN_ID=$CHAIN_ID \
		MULTIVAULT_CONTRACT_ADDRESS=$MULTIVAULT_CONTRACT_ADDRESS \
		MULTIVAULT_START_BLOCK=$MULTIVAULT_START_BLOCK \
		MULTIVAULT_END_BLOCK=$MULTIVAULT_END_BLOCK \
		compose --profile indexing up -d
else
	INTUITION_RPC_URL=$INTUITION_RPC_URL \
		CHAIN_ID=$CHAIN_ID \
		MULTIVAULT_CONTRACT_ADDRESS=$MULTIVAULT_CONTRACT_ADDRESS \
		MULTIVAULT_START_BLOCK=$MULTIVAULT_START_BLOCK \
		MULTIVAULT_END_BLOCK=$MULTIVAULT_END_BLOCK \
		compose --profile indexing up -d --build
fi

set_api_url_from_compose
wait_for_api
wait_for_indexer_exit
wait_for_projection_outputs

event_count=$(timescale_sql "SELECT count(*) FROM event_store WHERE is_canonical = true;")
checkpoint_count=$(timescale_sql "SELECT count(*) FROM projection_checkpoints WHERE last_sequence_number > 0;")
core_entities_checkpoint=$(timescale_sql "SELECT coalesce(max(last_sequence_number), 0) FROM projection_checkpoints WHERE projection_name = 'core_entities';")
core_entities_target_sequence=$(timescale_sql "SELECT coalesce(max(sequence_number), 0) FROM event_store WHERE is_canonical = true AND event_type IN ('AtomCreated', 'TripleCreated');")
stats_body=$WORK_DIR/stats.json
api_get /api/stats "$stats_body"
atom_count=$(json_file_get "$stats_body" data.atoms)

if [ -n "$EXPECTED_EVENT_COUNT" ] && [ "$event_count" -ne "$EXPECTED_EVENT_COUNT" ]; then
	fail "expected $EXPECTED_EVENT_COUNT events, got $event_count"
fi
if [ -n "$EXPECTED_ATOM_COUNT" ] && [ "$atom_count" -ne "$EXPECTED_ATOM_COUNT" ]; then
	fail "expected $EXPECTED_ATOM_COUNT atoms, got $atom_count"
fi

context_event_count=$(timescale_sql "SELECT count(*) FROM event_store WHERE is_canonical = true AND event_type = 'AtomContextRegistered';")
if [ -n "$EXPECTED_CONTEXT_EVENT_COUNT" ] &&
	[ "$context_event_count" -ne "$EXPECTED_CONTEXT_EVENT_COUNT" ]; then
	fail "expected $EXPECTED_CONTEXT_EVENT_COUNT AtomContextRegistered events, got $context_event_count"
fi

printf 'Index smoke test passed: events=%s context_events=%s checkpoints=%s core_entities_checkpoint=%s/%s atoms=%s window=%s-%s\n' \
	"$event_count" "$context_event_count" "$checkpoint_count" "$core_entities_checkpoint" "$core_entities_target_sequence" "$atom_count" "$MULTIVAULT_START_BLOCK" "$MULTIVAULT_END_BLOCK"
