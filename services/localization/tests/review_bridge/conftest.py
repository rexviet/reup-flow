import pytest
from tests.support.review_project import project_inputs, put_sub_track

from localization.review_bridge.repository import Repository
from localization.review_bridge.service import Service


@pytest.fixture
def companion(review_store, tmp_path):
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    builder._build(spec, dub, ingest, subs, "engine")
    repo = Repository(review_store, tmp_path / "review")
    repo.materialize("7001", 1)
    return Service(repo)


@pytest.fixture
def sub_desk(review_store, tmp_path):
    """A source_sub project with the first two real subtitle lines (ids 0 and 1) and the one
    voice cue (17)."""
    builder, spec, dub, ingest, subs = project_inputs(review_store, tmp_path)
    track = put_sub_track(review_store, spec, subs, lines=2)
    builder._build(spec, dub, ingest, subs, "engine", track)
    repo = Repository(review_store, tmp_path / "review")
    repo.materialize("7001", 1)
    return Service(repo)
