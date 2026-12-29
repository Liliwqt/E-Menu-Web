"""Overlap independent RTDB GETs without caching snapshots or broadening reads."""

from concurrent.futures import ThreadPoolExecutor

# One shared limit per process, not a new pool for every authorization or request.
_READS = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ai-read")


def read_paths(db, *paths):
    """Return values in path order; propagate read failures to the caller."""
    def get(path):
        return db.reference(path).get()

    return tuple(_READS.map(get, paths))


def previous_request(db, grant, request_id):
    claim, usage = read_paths(
        db, f'aiRequests/{grant.company}/{grant.branch}/{request_id}',
        f'aiUsage/{grant.company}/{grant.branch}/{grant.period_start}/requests/{request_id}',
    )
    return claim or usage
