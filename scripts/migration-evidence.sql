-- Recognize only complete, known schema surfaces. Partial surfaces need reconciliation.
CREATE FUNCTION pg_temp.migration_present(migration text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  expected text[];
  item text;
  parts text[];
  found integer := 0;
  present boolean;
BEGIN
  CASE migration
    WHEN '260824-init-schema.sql' THEN expected := ARRAY[
      'public.profiles.sec_user_id:text', 'public.profiles.nickname:text', 'public.profiles.last_synced_at:timestamp with time zone',
      'public.jobs.id:uuid', 'public.jobs.sec_user_id:text', 'public.jobs.status:text', 'public.jobs.total_videos:integer',
      'public.jobs.enumerated_count:integer','public.jobs.downloaded_count:integer','public.jobs.failed_count:integer',
      'public.jobs.max_cursor:bigint','public.jobs.lease_expires_at:timestamp with time zone','public.jobs.error:text',
      'public.jobs.created_at:timestamp with time zone','public.jobs.updated_at:timestamp with time zone',
      'public.videos.aweme_id:text','public.videos.sec_user_id:text','public.videos.desc:text','public.videos.create_time:timestamp with time zone',
      'public.videos.duration_ms:integer','public.videos.play_addr:text','public.videos.url_expires_at:timestamp with time zone',
      'public.videos.storage_path:text','public.videos.status:text','public.videos.attempts:integer','public.videos.last_error:text',
      'public.videos.lease_expires_at:timestamp with time zone',
      'public.profiles_pkey','public.jobs_pkey','public.videos_pkey',
      'public.videos_pending_claim_idx','public.videos_downloading_lease_idx','public.videos_profile_recent_idx',
      'public.jobs_status_created_idx','public.jobs_enumerating_lease_idx','public.jobs_sec_user_id_idx','public.jobs@jobs_sec_user_id_fkey'];
    WHEN '261026-localization-outbox.sql' THEN expected := ARRAY[
      'public.localization_outbox.aweme_id:text','public.localization_outbox.generation:integer','public.localization_outbox.state:text',
      'public.localization_outbox.enqueued_at:timestamp with time zone','public.localization_outbox.next_attempt_at:timestamp with time zone',
      'public.localization_outbox.dispatched_at:timestamp with time zone','public.localization_outbox.workflow_id:text',
      'public.localization_outbox.dispatch_attempts:integer','public.localization_outbox.last_error:text',
      'public.localization_outbox_pkey','public.localization_outbox_due_idx',
      'public.localization_outbox@localization_outbox_aweme_id_fkey','public.localization_outbox@localization_outbox_state_check'];
    WHEN '261026-localization-core.sql' THEN expected := ARRAY[
      'localization.glossary.channel_id:text','localization.glossary.term_zh:text','localization.glossary.term_vi:text',
      'localization.glossary.note:text','localization.glossary.source_aweme_id:text','localization.glossary.workflow_id:text',
      'localization.glossary.created_at:timestamp with time zone',
      'localization.voice_rates.voice_hash:text','localization.voice_rates.syllables_per_sec:double precision',
      'localization.voice_rates.measured_at:timestamp with time zone',
      'localization.runs.aweme_id:text','localization.runs.generation:integer','localization.runs.workflow_id:text',
      'localization.runs.status:text','localization.runs.output_key:text','localization.runs.review_key:text',
      'localization.runs.verdict:jsonb','localization.runs.review_rounds:integer','localization.runs.needs_human:boolean',
      'localization.runs.updated_at:timestamp with time zone',
      'localization.glossary_pkey','localization.voice_rates_pkey','localization.runs_pkey',
      'localization.glossary@glossary_term_vi_check','localization.glossary@glossary_note_check',
      'localization.voice_rates@voice_rates_syllables_per_sec_check','localization.runs@runs_generation_check',
      'localization.runs@runs_review_rounds_check'];
    WHEN '261026-outbox-starter-grants.sql' THEN
      -- Idempotent grants are safe to actually apply, never infer them from tables.
      RETURN false;
    WHEN '261027-llm-cost.sql' THEN expected := ARRAY[
      'localization.llm_calls.generation_id:text','localization.llm_calls.aweme_id:text','localization.llm_calls.generation:integer',
      'localization.llm_calls.stage:text','localization.llm_calls.model:text','localization.llm_calls.prompt_tokens:integer',
      'localization.llm_calls.completion_tokens:integer','localization.llm_calls.cost_usd:numeric(14,8)',
      'localization.llm_calls.created_at:timestamp with time zone','localization.llm_calls_pkey','localization.llm_calls_run_idx',
      'localization.runs.llm_cost_usd:numeric(14,8)'];
    WHEN '261028-llm-call-provider.sql' THEN expected := ARRAY['localization.llm_calls.provider:text'];
    WHEN '261108-review-project-key.sql' THEN expected := ARRAY['localization.runs.project_key:text'];
    WHEN '261112-dashboard-intake.sql' THEN expected := ARRAY[
      'public.profiles.auto_localize:boolean','public.videos.localize_on_done:boolean',
      'public.review_decisions.aweme_id:text','public.review_decisions.generation:integer','public.review_decisions.decision:text',
      'public.review_decisions.approved_revision:text','public.review_decisions.confirm_mismatch:boolean',
      'public.review_decisions.note:text','public.review_decisions.decided_at:timestamp with time zone',
      'public.publications.aweme_id:text','public.publications.generation:integer','public.publications.state:text',
      'public.publications.platform:text','public.publications.post_url:text','public.publications.note:text',
      'public.publications.updated_at:timestamp with time zone',
      'public.studio_open_requests.id:bigint','public.studio_open_requests.aweme_id:text',
      'public.studio_open_requests.generation:integer','public.studio_open_requests.state:text',
      'public.studio_open_requests.error:text','public.studio_open_requests.requested_at:timestamp with time zone',
      'public.studio_open_requests.handled_at:timestamp with time zone',
      'public.dashboard_actions.id:bigint','public.dashboard_actions.aweme_id:text','public.dashboard_actions.action:text',
      'public.dashboard_actions.detail:jsonb','public.dashboard_actions.created_at:timestamp with time zone',
      'public.review_decisions_pkey','public.publications_pkey','public.studio_open_requests_pkey',
      'public.dashboard_actions_pkey','public.dashboard_actions_aweme_idx'];
    WHEN '261112-review-delivery.sql' THEN expected := ARRAY[
      'localization.final_renders.aweme_id:text','localization.final_renders.generation:integer',
      'localization.final_renders.approved_revision:text','localization.final_renders.state:text',
      'localization.final_renders.attempts:integer','localization.final_renders.claim:uuid',
      'localization.final_renders.lease_expires_at:timestamp with time zone','localization.final_renders.error:text',
      'localization.final_renders.final_key:text','localization.final_renders.srt_key:text',
      'localization.final_renders.rendered_at:timestamp with time zone',
      'localization.review_status.aweme_id:text','localization.review_status.generation:integer',
      'localization.review_status.revision:text','localization.review_status.cue_count:integer',
      'localization.review_status.mismatch_count:integer','localization.review_status.dirty:boolean',
      'localization.review_status.checked_at:timestamp with time zone',
      'localization.host_workers.name:text','localization.host_workers.seen_at:timestamp with time zone',
      'localization.host_workers.info:jsonb',
      'localization.final_renders_pkey','localization.final_renders_queued_idx','localization.review_status_pkey',
      'localization.host_workers_pkey'];
    WHEN '261113-sequential-queue.sql' THEN expected := ARRAY[
      'public.auto_queue_inflight.one:boolean','public.auto_queue_inflight.aweme_id:text',
      'public.auto_queue_inflight.generation:integer',
      'public.auto_queue_inflight.released_at:timestamp with time zone','public.auto_queue_inflight_pkey'];
    WHEN '261114-auto-queue-switch.sql' THEN expected := ARRAY[
      'public.auto_queue_settings.one:boolean','public.auto_queue_settings.enabled:boolean',
      'public.auto_queue_settings.updated_at:timestamp with time zone','public.auto_queue_settings_pkey'];
    WHEN '261114-collections.sql' THEN expected := ARRAY[
      'public.collections.id:uuid','public.collections.kind:text','public.collections.external_id:text',
      'public.collections.sec_user_id:text','public.collections.name:text','public.collections.bgm_offset_db:real',
      'public.collections.caption_text_color:text','public.collections.cover_color:text',
      'public.collections.cover_opacity_pct:smallint','public.collections.save_subdir:text',
      'public.collections.created_at:timestamp with time zone','public.collections.updated_at:timestamp with time zone',
      'public.videos.collection_id:uuid','public.videos.mix_episode:integer','public.videos.collection_manual:boolean',
      'public.jobs.collection_id:uuid',
      'public.folder_exports.id:bigint','public.folder_exports.aweme_id:text','public.folder_exports.generation:integer',
      'public.folder_exports.collection_id:uuid','public.folder_exports.target_subdir:text',
      'public.folder_exports.file_stem:text','public.folder_exports.final_key:text','public.folder_exports.srt_key:text',
      'public.folder_exports.state:text','public.folder_exports.claim:uuid',
      'public.folder_exports.lease_expires_at:timestamp with time zone','public.folder_exports.error:text',
      'public.folder_exports.files:jsonb','public.folder_exports.requested_at:timestamp with time zone',
      'public.folder_exports.handled_at:timestamp with time zone',
      'public.collections_pkey','public.folder_exports_pkey','public.videos_collection_recent_idx',
      'public.folder_exports_open_idx','public.folder_exports_one_open_idx',
      'public.collections@collections_kind_external_id_key','public.collections@collections_external_id_check',
      'public.collections@collections_owner_check','public.folder_exports@folder_exports_file_stem_check',
      'public.videos@videos_collection_id_fkey',
      'public.jobs@jobs_collection_id_fkey'];
    WHEN '261114-glossary-collection-scope.sql' THEN expected := ARRAY[
      'localization.glossary.collection_id:uuid','localization.glossary@glossary_collection_id_fkey'];
    WHEN '261114-collection-cover-geometry.sql' THEN expected := ARRAY[
      'public.collections.cover_offset_pct:smallint','public.collections.cover_width_pct:smallint',
      'public.collections.cover_height_pct:smallint'];
    WHEN '261206-collection-caption-size.sql' THEN expected := ARRAY[
      'public.collections.caption_size_pct:smallint'];
    WHEN '261206-collection-volumes.sql' THEN expected := ARRAY[
      'public.collections.bgm_volume_pct:smallint','public.collections.original_voice_pct:smallint'];
    WHEN '261206-collection-render-speed.sql' THEN expected := ARRAY[
      'public.collections.render_speed_pct:smallint'];
    WHEN '261115-outbox-bypass-skips.sql' THEN expected := ARRAY[
      'public.localization_outbox.bypass_skips:boolean'];
    WHEN '261115-final-renders-state-idx.sql' THEN expected := ARRAY['localization.final_renders_state_idx'];
    WHEN '261115-collection-watermarks.sql' THEN expected := ARRAY[
      'public.collection_watermarks.id:uuid','public.collection_watermarks.collection_id:uuid',
      'public.collection_watermarks.image_key:text','public.collection_watermarks.image_sha256:text',
      'public.collection_watermarks.frame_width:integer','public.collection_watermarks.frame_height:integer',
      'public.collection_watermarks.aweme_id:text','public.collection_watermarks.time_ms:integer',
      'public.collection_watermarks.x:integer','public.collection_watermarks.y:integer',
      'public.collection_watermarks.w:integer','public.collection_watermarks.h:integer',
      'public.collection_watermarks.created_at:timestamp with time zone',
      'public.collection_watermarks_pkey','public.collection_watermarks_collection_idx',
      'public.collection_watermarks@collection_watermarks_image_key_key',
      'public.collection_watermarks@collection_watermarks_region_check'];
    WHEN '261115-collection-watermark-uploads.sql' THEN
      -- Only drops NOT NULL and replaces a check, both idempotent in effect; apply it.
      RETURN false;
    WHEN '261126-product-matches.sql' THEN expected := ARRAY[
      'public.product_matches.id:uuid','public.product_matches.item_id:text',
      'public.product_matches.attempts:integer','public.product_matches.collection_id:uuid',
      'public.product_match_candidates.match_id:uuid','public.product_match_candidates.text_tier:smallint',
      'public.product_match_candidates.cover_key:text',
      'public.product_matches_pkey','public.product_matches_open_idx','public.product_matches_one_open_idx',
      'public.product_matches_item_idx','public.product_match_candidates_pkey',
      'public.product_match_candidates_aweme_idx',
      'public.product_matches@product_matches_claim_check',
      'public.product_match_candidates@product_match_candidates_rank_key'];
    WHEN '261202-outfit-projects.sql' THEN expected := ARRAY[
      'public.outfit_projects.id:uuid','public.outfit_projects.character_key:text',
      'public.outfit_projects.background_key:text','public.outfit_projects.video_seconds:smallint',
      'public.outfit_projects.final_job_id:uuid',
      'public.outfit_items.id:uuid','public.outfit_items.project_id:uuid','public.outfit_items.position:smallint',
      'public.outfit_items.cut_seconds:double precision',
      'public.outfit_jobs.id:uuid','public.outfit_jobs.item_id:uuid','public.outfit_jobs.kind:text',
      'public.outfit_jobs.input:jsonb','public.outfit_jobs.attempts:integer',
      'public.outfit_jobs.lease_expires_at:timestamp with time zone',
      'public.outfit_jobs.provider_task_id:text',
      'public.outfit_projects_pkey','public.outfit_items_pkey','public.outfit_jobs_pkey',
      'public.outfit_jobs_open_idx','public.outfit_jobs_item_idx','public.outfit_jobs_project_idx',
      'public.outfit_jobs_one_open_idx','public.outfit_jobs_one_open_concat_idx',
      'public.outfit_items@outfit_items_position_key','public.outfit_items@outfit_items_project_id_key',
      'public.outfit_jobs@outfit_jobs_item_fkey',
      'public.outfit_jobs@outfit_jobs_claim_check','public.outfit_jobs@outfit_jobs_output_check',
      'public.outfit_jobs@outfit_jobs_item_check','public.outfit_jobs@outfit_jobs_provider_check',
      'public.outfit_jobs@outfit_jobs_provider_task_check'];
    WHEN '261203-outfit-node-canvas.sql' THEN expected := ARRAY[
      'public.outfit_nodes.id:uuid','public.outfit_nodes.project_id:uuid','public.outfit_nodes.type:text',
      'public.outfit_nodes.x:double precision','public.outfit_nodes.y:double precision',
      'public.outfit_nodes.upload_key:text','public.outfit_nodes.prompt:text',
      'public.outfit_nodes.cut_seconds:double precision','public.outfit_nodes.transition:text',
      'public.outfit_nodes.output_job_id:uuid',
      'public.outfit_edges.id:uuid','public.outfit_edges.project_id:uuid','public.outfit_edges.source_id:uuid',
      'public.outfit_edges.target_id:uuid','public.outfit_edges.slot:text','public.outfit_edges.position:smallint',
      'public.outfit_jobs.node_id:uuid',
      'public.outfit_nodes_pkey','public.outfit_edges_pkey','public.outfit_jobs_node_idx',
      'public.outfit_nodes@outfit_nodes_upload_check','public.outfit_nodes@outfit_nodes_prompt_check',
      'public.outfit_nodes@outfit_nodes_cut_check','public.outfit_nodes@outfit_nodes_transition_check',
      'public.outfit_nodes@outfit_nodes_output_check','public.outfit_nodes@outfit_nodes_project_id_key',
      'public.outfit_edges@outfit_edges_position_check','public.outfit_edges@outfit_edges_self_check','public.outfit_edges@outfit_edges_source_fkey',
      'public.outfit_edges@outfit_edges_target_fkey','public.outfit_edges@outfit_edges_slot_key',
      'public.outfit_edges@outfit_edges_source_target_slot_key',
      'public.outfit_jobs@outfit_jobs_node_fkey'];
    WHEN '261206-notifications.sql' THEN expected := ARRAY[
      'public.notifications.id:uuid','public.notifications.kind:text','public.notifications.dedupe_key:text',
      'public.notifications.title:text','public.notifications.body:text','public.notifications.target_type:text',
      'public.notifications.target_ref:text','public.notifications.created_at:timestamp(3) with time zone',
      'public.notifications.read_at:timestamp with time zone','public.notifications.resolved_at:timestamp with time zone',
      'public.profiles.followed:boolean','public.profiles.follow_watermark:timestamp with time zone',
      'public.notifications_pkey','public.notifications_recent_idx','public.notifications_unread_idx',
      'public.notifications@notifications_dedupe_key_key','public.notifications@notifications_kind_check',
      'public.notifications@notifications_target_type_check'];
    WHEN '261115-outbox-bypass-skips-grant.sql' THEN
      -- Idempotent grants are safe to actually apply, never infer them from tables.
      RETURN false;
    ELSE RAISE EXCEPTION 'Unknown migration %, reconcile manually', migration;
  END CASE;
  -- After the glossary moved to collections, the core migration's glossary is
  -- keyed by collection_id; either key is that migration's complete surface.
  IF migration = '261026-localization-core.sql' AND EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = to_regclass('localization.glossary')
      AND attname = 'collection_id' AND NOT attisdropped
  ) THEN
    expected := array_replace(expected, 'localization.glossary.channel_id:text',
                              'localization.glossary.collection_id:uuid');
  END IF;
  -- The music volume replaced the dB offset: once bgm_volume_pct exists, the
  -- collections migration's complete surface has it in place of bgm_offset_db.
  IF migration = '261114-collections.sql' AND EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.collections')
      AND attname = 'bgm_volume_pct' AND NOT attisdropped
  ) THEN
    expected := array_replace(expected, 'public.collections.bgm_offset_db:real',
                              'public.collections.bgm_volume_pct:smallint');
  END IF;
  -- The node canvas replaced the outfit list: once outfit_nodes exists, the outfit
  -- migration's complete surface is what the node-canvas migration kept of it.
  IF migration = '261202-outfit-projects.sql' AND to_regclass('public.outfit_nodes') IS NOT NULL THEN
    expected := ARRAY[
      'public.outfit_projects.id:uuid','public.outfit_projects.video_seconds:smallint',
      'public.outfit_jobs.id:uuid','public.outfit_jobs.kind:text',
      'public.outfit_jobs.input:jsonb','public.outfit_jobs.attempts:integer',
      'public.outfit_jobs.lease_expires_at:timestamp with time zone',
      'public.outfit_jobs.provider_task_id:text',
      'public.outfit_projects_pkey','public.outfit_jobs_pkey',
      'public.outfit_jobs_open_idx','public.outfit_jobs_project_idx','public.outfit_jobs_one_open_idx',
      'public.outfit_jobs@outfit_jobs_claim_check','public.outfit_jobs@outfit_jobs_output_check',
      'public.outfit_jobs@outfit_jobs_provider_check','public.outfit_jobs@outfit_jobs_provider_task_check'];
  END IF;
  FOREACH item IN ARRAY expected LOOP
    parts := string_to_array(split_part(item, ':', 1), '.');
    IF position('@' in item) > 0 THEN
      SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid = to_regclass(split_part(item, '@', 1))
        AND conname = split_part(item, '@', 2)) INTO present;
    ELSIF array_length(parts, 1) = 2 THEN
      present := to_regclass(item) IS NOT NULL;
    ELSE
      SELECT EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = to_regclass(parts[1] || '.' || parts[2])
          AND a.attname = parts[3] AND NOT a.attisdropped
          AND format_type(a.atttypid, a.atttypmod) = split_part(item, ':', 2)
      ) INTO present;
      -- An existing column with a different type is partial, never absent.
      IF NOT present AND EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = to_regclass(parts[1] || '.' || parts[2])
          AND a.attname = parts[3] AND NOT a.attisdropped
      ) THEN RAISE EXCEPTION 'Unrecognized schema for %, reconcile manually', item; END IF;
    END IF;
    IF present THEN found := found + 1; END IF;
  END LOOP;
  IF found > 0 AND found < cardinality(expected) THEN
    RAISE EXCEPTION 'Partial schema for %, reconcile manually', migration;
  END IF;
  RETURN found = cardinality(expected);
END $$;
