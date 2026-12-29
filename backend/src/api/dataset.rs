use std::{collections::HashSet, path::Path, sync::Arc};

use anyhow::{Context, Result, bail};
use arrow_schema::Schema as ArrowSchema;
use axum::{
    Json,
    extract::{Query, State},
};
use futures::{StreamExt, TryStreamExt, stream};
use lance::{
    Dataset,
    dataset::{fragment::FileFragment, refs::BranchContents},
    index::DatasetIndexExt,
    io::{ObjectStore, ObjectStoreParams, ObjectStoreRegistry},
};
use serde::Deserialize;
use uuid::Uuid;

use crate::models::{
    BranchHistory, ConnectResponse, DataFileView, DatasetInfo, DeletionView, FragmentView,
    IndexView, ManifestView, ReferenceCatalog, ResolveResponse, ResolvedDatasetEntry, SchemaField,
    TagView, VersionView,
};

use super::{
    error::ApiError,
    namespace,
    schema::is_blob_field,
    state::{AppState, ConnectionQuery, DiscoveryEntry, SessionEntry, connected, discovered},
};

// Maximum number of deleted row offsets included in the UI preview.
const MAX_DELETION_OFFSETS: usize = 2_000;
// Bound storage fan-out while overlapping independent metadata reads.
const METADATA_LOAD_CONCURRENCY: usize = 16;
// Bound immediate child directories probed when expanding a pack folder.
const MAX_FOLDER_CANDIDATES: usize = 64;

pub(crate) async fn dataset_info(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ConnectionQuery>,
) -> Result<Json<Arc<DatasetInfo>>, ApiError> {
    let connection = connected(&state, query.connection_id)?;
    Ok(Json(connection.info))
}

#[derive(Debug, Deserialize)]
struct WorkspaceTableRef {
    name: String,
    #[serde(default)]
    discovery_id: Option<Uuid>,
    #[serde(default)]
    reference: Option<String>,
    #[serde(default)]
    source_connection_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ConnectRequest {
    discovery_id: Uuid,
    reference: Option<String>,
    #[serde(default)]
    workspace_tables: Vec<WorkspaceTableRef>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DiscoverRequest {
    uri: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct ResolveRequest {
    uris: Vec<String>,
}

pub(crate) async fn discover_dataset(
    State(state): State<Arc<AppState>>,
    Json(request): Json<DiscoverRequest>,
) -> Result<Json<ReferenceCatalog>, ApiError> {
    Ok(Json(discover(&state, request).await?))
}

async fn discover(state: &AppState, request: DiscoverRequest) -> Result<ReferenceCatalog> {
    let uri = request.uri.trim();
    if uri.is_empty() {
        bail!("dataset location cannot be empty");
    }
    open_and_discover(state, uri).await
}

pub(crate) async fn resolve_datasets(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ResolveRequest>,
) -> Result<Json<ResolveResponse>, ApiError> {
    Ok(Json(resolve(&state, request).await?))
}

async fn resolve(state: &AppState, request: ResolveRequest) -> Result<ResolveResponse> {
    let mut uris = Vec::new();
    let mut seen_inputs = HashSet::new();
    for raw in request.uris {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() && seen_inputs.insert(trimmed.clone()) {
            uris.push(trimmed);
        }
    }
    if uris.is_empty() {
        bail!("at least one dataset or folder location is required");
    }

    let mut discovered_entries: Vec<(String, ReferenceCatalog)> = Vec::new();
    let mut expanded_folders = Vec::new();
    let mut seen_resolved = HashSet::new();

    for raw_uri in uris {
        let (entries, was_folder) = resolve_one_uri(state, &raw_uri).await?;
        if was_folder {
            expanded_folders.push(raw_uri);
        }
        for (resolved_uri, catalog) in entries {
            if seen_resolved.insert(resolved_uri.clone()) {
                discovered_entries.push((resolved_uri, catalog));
            }
        }
    }

    let mut used_names = HashSet::new();
    let datasets = discovered_entries
        .into_iter()
        .map(|(uri, catalog)| {
            let name = derive_table_alias(&uri, &mut used_names);
            ResolvedDatasetEntry { name, uri, catalog }
        })
        .collect();

    Ok(ResolveResponse {
        datasets,
        expanded_folders,
    })
}

async fn resolve_one_uri(
    state: &AppState,
    raw_uri: &str,
) -> Result<(Vec<(String, ReferenceCatalog)>, bool)> {
    match open_and_discover(state, raw_uri).await {
        Ok(catalog) => Ok((vec![(raw_uri.to_string(), catalog)], false)),
        Err(direct_error) => {
            let children = list_immediate_subdirs(raw_uri).await.unwrap_or_default();
            let child_results = stream::iter(children)
                .map(|child_name| {
                    let child_uri = join_uri(raw_uri, &child_name);
                    async move {
                        open_and_discover(state, &child_uri)
                            .await
                            .ok()
                            .map(|catalog| (child_uri, catalog))
                    }
                })
                .buffered(METADATA_LOAD_CONCURRENCY)
                .collect::<Vec<_>>()
                .await;
            let opened: Vec<_> = child_results.into_iter().flatten().collect();
            if opened.is_empty() {
                return Err(direct_error.context(format!(
                    "failed to open {raw_uri} as a Lance dataset or folder containing Lance datasets"
                )));
            }
            Ok((opened, true))
        }
    }
}

async fn open_and_discover(state: &AppState, uri: &str) -> Result<ReferenceCatalog> {
    let root = Arc::new(
        Dataset::open(uri)
            .await
            .with_context(|| format!("failed to open Lance dataset {uri}"))?,
    );
    let (branch_contents, tag_contents) =
        tokio::try_join!(root.list_branches(), async { root.tags().list().await })?;

    let mut tags: Vec<_> = tag_contents
        .into_iter()
        .map(|(name, contents)| TagView {
            name,
            branch: contents.branch.unwrap_or_else(|| "main".to_string()),
            version: contents.version,
        })
        .collect();
    tags.sort_by(|left, right| left.name.cmp(&right.name));

    let mut branch_names: Vec<_> = branch_contents.keys().cloned().collect();
    branch_names.sort();
    branch_names.insert(0, "main".to_string());

    let branches = stream::iter(branch_names)
        .map(|name| {
            let branch = branch_contents.get(&name);
            load_branch_history(&root, name, branch, &tags)
        })
        .buffered(METADATA_LOAD_CONCURRENCY)
        .try_collect::<Vec<_>>()
        .await?;

    let discovery_id = Uuid::new_v4();
    state
        .discoveries
        .insert(discovery_id, DiscoveryEntry::new((root, uri.to_string())));
    Ok(ReferenceCatalog {
        discovery_id,
        uri: uri.to_string(),
        branches,
        tags,
    })
}

async fn list_immediate_subdirs(uri: &str) -> Result<Vec<String>> {
    if !uri.contains("://") {
        let mut entries = tokio::fs::read_dir(Path::new(uri)).await?;
        let mut names = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            if entry
                .file_type()
                .await
                .is_ok_and(|file_type| file_type.is_dir())
                && let Some(name) = entry.file_name().to_str()
                && !name.is_empty()
            {
                names.push(name.to_string());
            }
        }
        names.sort();
        names.truncate(MAX_FOLDER_CANDIDATES);
        return Ok(names);
    }

    let registry = Arc::new(ObjectStoreRegistry::default());
    let params = ObjectStoreParams::default();
    let (store, base_path) = ObjectStore::from_uri_and_params(registry, uri, &params).await?;
    let list = store.list_with_delimiter(Some(&base_path)).await?;
    let mut names: Vec<String> = list
        .common_prefixes
        .into_iter()
        .filter_map(|prefix| prefix.filename().map(ToOwned::to_owned))
        .collect();
    names.sort();
    names.truncate(MAX_FOLDER_CANDIDATES);
    Ok(names)
}

fn join_uri(base: &str, child: &str) -> String {
    let trimmed_base = base.trim_end_matches('/');
    let trimmed_child = child.trim_matches('/');
    format!("{trimmed_base}/{trimmed_child}")
}

fn derive_table_alias(uri: &str, used: &mut HashSet<String>) -> String {
    let trimmed = uri.trim().trim_end_matches('/');
    let raw_segment = trimmed.rsplit('/').next().unwrap_or("table");
    let stem = raw_segment.strip_suffix(".lance").unwrap_or(raw_segment);

    let mut base = String::with_capacity(stem.len());
    for ch in stem.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == '_' {
            base.push(lower);
        } else {
            base.push('_');
        }
    }
    let base = base.trim_matches('_').to_string();
    let mut base = if base.is_empty() {
        "table".to_string()
    } else if !matches!(base.chars().next(), Some(c) if c.is_ascii_lowercase() || c == '_') {
        format!("t_{base}")
    } else {
        base
    };
    if base == "dataset" {
        base = "dataset_table".to_string();
    }
    base.truncate(63);

    if used.insert(base.clone()) {
        return base;
    }
    let mut suffix = 2usize;
    loop {
        let suffix_str = format!("_{suffix}");
        let max_prefix = 63usize.saturating_sub(suffix_str.len());
        let mut candidate = base.chars().take(max_prefix).collect::<String>();
        candidate.push_str(&suffix_str);
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

async fn load_branch_history(
    root: &Dataset,
    name: String,
    branch: Option<&BranchContents>,
    tags: &[TagView],
) -> Result<BranchHistory> {
    let dataset = if name == "main" {
        root.clone()
    } else {
        root.checkout_branch(&name).await?
    };
    let loaded_version = dataset.version();
    let versions = dataset
        .version_refs()
        .await?
        .into_iter()
        .map(|version| VersionView {
            version: version.version,
            total_rows: (version.version == loaded_version.version)
                .then(|| {
                    loaded_version
                        .metadata
                        .get("total_rows")
                        .and_then(|value| value.parse().ok())
                })
                .flatten(),
            tags: tags
                .iter()
                .filter(|tag| tag.branch == name && tag.version == version.version)
                .map(|tag| tag.name.clone())
                .collect(),
        })
        .collect();
    Ok(BranchHistory {
        name,
        parent_branch: branch.and_then(|branch| branch.parent_branch.clone()),
        parent_version: branch.map(|branch| branch.parent_version),
        versions,
    })
}

pub(crate) async fn connect_dataset(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ConnectRequest>,
) -> Result<Json<ConnectResponse>, ApiError> {
    Ok(Json(connect(&state, request).await?))
}

async fn connect(state: &AppState, request: ConnectRequest) -> Result<ConnectResponse> {
    let (root, uri) = discovered(state, request.discovery_id)?;
    let reference = request.reference.as_deref().unwrap_or("main").trim();
    let reference = if reference.is_empty() {
        "main"
    } else {
        reference
    };
    let dataset = resolve_reference(root, reference).await?;
    let dataset_info = Arc::new(build_dataset_info(&dataset, &uri, reference).await?);
    let connection = state.connected_dataset(dataset, dataset_info.clone());

    for sibling in request.workspace_tables {
        if let Some(source_connection_id) = sibling.source_connection_id {
            if let Ok(sibling_conn) = connected(state, source_connection_id) {
                let _ = namespace::register_pinned_source(
                    &connection.sql_tables,
                    sibling.name,
                    sibling_conn.info.uri.clone(),
                    sibling_conn.dataset,
                )
                .await;
            }
        } else if let Some(sibling_discovery_id) = sibling.discovery_id
            && let Ok((sibling_root, sibling_uri)) = discovered(state, sibling_discovery_id)
        {
            let sib_ref = sibling
                .reference
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("main");
            if let Ok(sibling_ds) = resolve_reference(sibling_root, sib_ref).await {
                let _ = namespace::register_pinned_source(
                    &connection.sql_tables,
                    sibling.name,
                    sibling_uri,
                    sibling_ds,
                )
                .await;
            }
        }
    }

    let connection_id = Uuid::new_v4();
    state
        .connections
        .insert(connection_id, SessionEntry::new(connection));
    Ok(ConnectResponse {
        connection_id,
        dataset: dataset_info,
    })
}

#[derive(Clone, Copy)]
enum DatasetReference<'a> {
    Main,
    Version(u64),
    Branch(&'a str),
    Tag(&'a str),
    BranchVersion(&'a str, u64),
}

impl std::fmt::Display for DatasetReference<'_> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Main => formatter.write_str("main"),
            Self::Version(version) => write!(formatter, "version {version}"),
            Self::Branch(branch) => write!(formatter, "branch {branch}"),
            Self::Tag(tag) => write!(formatter, "tag {tag}"),
            Self::BranchVersion(branch, version) => write!(formatter, "{branch} version {version}"),
        }
    }
}

async fn resolve_reference(root: Arc<Dataset>, reference: &str) -> Result<Arc<Dataset>> {
    let target = if reference.eq_ignore_ascii_case("main") {
        DatasetReference::Main
    } else if let Ok(version) = reference.parse() {
        DatasetReference::Version(version)
    } else if let Some(version) = reference.strip_prefix("version:") {
        DatasetReference::Version(
            version
                .parse()
                .with_context(|| format!("invalid version reference {reference}"))?,
        )
    } else if let Some(branch) = reference.strip_prefix("branch:") {
        DatasetReference::Branch(branch)
    } else if let Some(tag) = reference.strip_prefix("tag:") {
        DatasetReference::Tag(tag)
    } else if let Some((branch, version)) = reference.rsplit_once(':')
        && let Ok(version) = version.parse()
    {
        DatasetReference::BranchVersion(branch, version)
    } else if root.list_branches().await?.contains_key(reference) {
        DatasetReference::Branch(reference)
    } else if root.tags().list().await?.contains_key(reference) {
        DatasetReference::Tag(reference)
    } else {
        bail!(
            "reference '{reference}' was not found as a branch or tag; use a numeric version, branch:<name>, or tag:<name>"
        )
    };

    if matches!(target, DatasetReference::Main) {
        return Ok(root);
    }
    let dataset = match target {
        DatasetReference::Main => unreachable!(),
        DatasetReference::Version(version) => root.checkout_version(version).await,
        DatasetReference::Branch(branch) => root.checkout_branch(branch).await,
        DatasetReference::Tag(tag) => root.checkout_version(tag).await,
        DatasetReference::BranchVersion(branch, version) => {
            root.checkout_version((branch, version)).await
        }
    }
    .with_context(|| format!("failed to check out {target}"))?;
    Ok(Arc::new(dataset))
}

async fn build_fragment_view(file_fragment: FileFragment) -> Result<FragmentView> {
    let physical_rows = file_fragment.physical_rows().await?;
    let metadata = file_fragment.metadata();
    let (deletion, deleted_rows) = if let Some(deletion_file) = &metadata.deletion_file {
        let vector = file_fragment.get_deletion_vector().await?;
        let (count, offsets) = if let Some(vector) = vector.as_deref() {
            let count = vector.len();
            let mut offsets = Vec::new();
            if count > 0 {
                offsets.reserve(count.min(MAX_DELETION_OFFSETS));
                offsets.extend(vector.iter().take(MAX_DELETION_OFFSETS));
            }
            (count, offsets)
        } else {
            (0, Vec::new())
        };
        let file_type = format!("{:?}", deletion_file.file_type);
        let extension = if file_type.to_ascii_lowercase().contains("array") {
            "arrow"
        } else {
            "bin"
        };
        (
            Some(DeletionView {
                path: format!(
                    "_deletions/{}-{}-{}.{}",
                    metadata.id, deletion_file.read_version, deletion_file.id, extension
                ),
                file_type,
                read_version: deletion_file.read_version,
                id: deletion_file.id,
                count,
                offsets,
                offsets_truncated: count > MAX_DELETION_OFFSETS,
            }),
            count,
        )
    } else {
        (None, 0)
    };
    let visible_rows = physical_rows.checked_sub(deleted_rows).with_context(|| {
            format!(
                "fragment {} reports {deleted_rows} deleted rows but only {physical_rows} physical rows",
                metadata.id
            )
        })?;

    Ok(FragmentView {
        id: metadata.id,
        physical_rows: Some(physical_rows),
        visible_rows: Some(visible_rows),
        files: metadata
            .files
            .iter()
            .map(|file| DataFileView {
                path: format!("data/{}", file.path),
                fields: file.fields.to_vec(),
                column_indices: file.column_indices.to_vec(),
                format: format!("{}.{}", file.file_major_version, file.file_minor_version),
                size_bytes: file.file_size_bytes.get().map(u64::from),
                base_id: file.base_id,
            })
            .collect(),
        deletion,
    })
}

pub(super) async fn build_dataset_info(
    dataset: &Dataset,
    dataset_uri: &str,
    reference: &str,
) -> Result<DatasetInfo> {
    let manifest = dataset.manifest();
    let arrow_schema = ArrowSchema::from(&manifest.schema);
    let blob_columns: HashSet<_> = arrow_schema
        .fields()
        .iter()
        .filter(|field| is_blob_field(field))
        .map(|field| field.name().as_str())
        .collect();

    let schema = arrow_schema
        .fields()
        .iter()
        .map(|field| SchemaField {
            name: field.name().clone(),
            data_type: field.data_type().to_string(),
            nullable: field.is_nullable(),
            media: blob_columns.contains(field.name().as_str()),
            metadata: field
                .metadata()
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        })
        .collect();
    let indices = dataset
        .describe_indices(None)
        .await?
        .into_iter()
        .map(|index| IndexView {
            name: index.name().to_string(),
            index_type: index.index_type().to_string(),
            type_url: index.type_url().to_string(),
            fields: index
                .field_ids()
                .iter()
                .map(|field_id| {
                    manifest
                        .schema
                        .field_by_id(*field_id as i32)
                        .map(|field| field.name.clone())
                        .unwrap_or_else(|| format!("#{field_id}"))
                })
                .collect(),
            rows_indexed: index.rows_indexed(),
            segment_count: index.segments().len(),
            total_size_bytes: index.total_size_bytes(),
            details: index
                .details()
                .ok()
                .and_then(|details| serde_json::from_str(&details).ok()),
        })
        .collect();

    let fragments = stream::iter(dataset.get_fragments())
        .map(build_fragment_view)
        .buffered(METADATA_LOAD_CONCURRENCY)
        .try_collect::<Vec<_>>()
        .await?;
    let rows = fragments
        .iter()
        .map(|fragment| fragment.visible_rows.unwrap_or(0))
        .sum();

    let manifest_location = dataset.manifest_location();
    Ok(DatasetInfo {
        uri: dataset_uri.to_string(),
        reference: reference.to_string(),
        version: manifest.version,
        branch: manifest
            .branch
            .clone()
            .unwrap_or_else(|| "main".to_string()),
        rows,
        schema,
        indices,
        manifest: ManifestView {
            version: manifest.version,
            path: manifest_location.path.to_string(),
            size: manifest_location.size,
            writer_version: manifest
                .writer_version
                .as_ref()
                .map(|value| format!("{value:?}")),
            timestamp_nanos: manifest.timestamp_nanos.to_string(),
            reader_feature_flags: manifest.reader_feature_flags,
            writer_feature_flags: manifest.writer_feature_flags,
            next_row_id: manifest.next_row_id,
            max_fragment_id: manifest.max_fragment_id,
            transaction_file: manifest.transaction_file.clone(),
            data_storage_format: format!("{:?}", manifest.data_storage_format),
            config: manifest
                .config
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
            table_metadata: manifest
                .table_metadata
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
            base_paths: manifest
                .base_paths
                .iter()
                .map(|(key, value)| (key.to_string(), format!("{value:?}")))
                .collect(),
        },
        fragments,
    })
}

#[cfg(test)]
mod tests {
    use arrow_array::{Int32Array, RecordBatch, RecordBatchIterator};
    use arrow_schema::{DataType, Field, Schema as TestArrowSchema};

    use super::*;
    use crate::api::state::{AppState, connected, discovered};

    #[tokio::test]
    async fn connect_reuses_the_discovered_dataset_root() {
        let schema = Arc::new(TestArrowSchema::new(vec![Field::new(
            "value",
            DataType::Int32,
            false,
        )]));
        let batch = RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![1]))])
            .unwrap();
        let reader = RecordBatchIterator::new(vec![Ok(batch)].into_iter(), schema);
        let path =
            std::env::temp_dir().join(format!("lance-inspector-discovery-{}", Uuid::new_v4()));
        let uri = path.to_string_lossy().into_owned();
        Dataset::write(reader, &uri, None).await.unwrap();

        let state = AppState::new();
        let catalog = discover(&state, DiscoverRequest { uri }).await.unwrap();
        let (discovered_root, _) = discovered(&state, catalog.discovery_id).unwrap();

        let response = connect(
            &state,
            ConnectRequest {
                discovery_id: catalog.discovery_id,
                reference: Some("main".to_string()),
                workspace_tables: vec![],
            },
        )
        .await
        .unwrap();
        let connection = connected(&state, response.connection_id).unwrap();

        assert!(Arc::ptr_eq(&discovered_root, &connection.dataset));
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn concurrent_metadata_preserves_order_deletions_and_references() {
        let schema = Arc::new(ArrowSchema::new(vec![Field::new(
            "value",
            DataType::Int32,
            false,
        )]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int32Array::from_iter_values(0..80))],
        )
        .unwrap();
        let reader = RecordBatchIterator::new(vec![Ok(batch)], schema);
        // Discovery reopens the source through a separate object store.
        let root = tempfile::tempdir().unwrap();
        let uri = root.path().join("opening-test.lance").display().to_string();
        let mut dataset = Dataset::write(
            reader,
            &uri,
            Some(lance::dataset::write::WriteParams {
                max_rows_per_file: 4,
                max_rows_per_group: 4,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        dataset.delete("value % 4 = 0").await.unwrap();
        let info = build_dataset_info(&dataset, &uri, "main").await.unwrap();
        assert_eq!(info.rows, 60);
        assert_eq!(info.fragments.len(), 20);
        for (expected_id, fragment) in info.fragments.iter().enumerate() {
            assert_eq!(fragment.id, expected_id as u64);
            assert_eq!(fragment.physical_rows, Some(4));
            assert_eq!(fragment.visible_rows, Some(3));
            let deletion = fragment.deletion.as_ref().unwrap();
            assert_eq!(deletion.count, 1);
            assert_eq!(deletion.offsets, vec![0]);
            assert!(!deletion.offsets_truncated);
        }

        let version = dataset.version().version;
        dataset.tags().create("snapshot", version).await.unwrap();
        for index in (0..20).rev() {
            dataset
                .create_branch(&format!("branch-{index:02}"), version, None)
                .await
                .unwrap();
        }
        let catalog = discover(&AppState::new(), DiscoverRequest { uri })
            .await
            .unwrap();
        let expected_names: Vec<_> = std::iter::once("main".to_string())
            .chain((0..20).map(|index| format!("branch-{index:02}")))
            .collect();
        assert_eq!(
            catalog
                .branches
                .iter()
                .map(|branch| branch.name.clone())
                .collect::<Vec<_>>(),
            expected_names
        );
        assert_eq!(catalog.tags.len(), 1);
        assert_eq!(catalog.tags[0].name, "snapshot");
        assert!(
            catalog.branches[0]
                .versions
                .iter()
                .any(|entry| entry.version == version && entry.tags == ["snapshot"])
        );
        for branch in &catalog.branches[1..] {
            assert_eq!(branch.parent_version, Some(version));
            assert!(!branch.versions.is_empty());
            assert!(branch.versions.iter().all(|entry| entry.tags.is_empty()));
        }
    }

    async fn write_id_table(path: &Path, col_name: &str, values: &[i32]) {
        let schema = Arc::new(ArrowSchema::new(vec![Field::new(
            col_name,
            DataType::Int32,
            false,
        )]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int32Array::from_iter_values(
                values.iter().copied(),
            ))],
        )
        .unwrap();
        let reader = RecordBatchIterator::new(vec![Ok(batch)], schema);
        Dataset::write(reader, path.to_str().unwrap(), None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn resolves_single_dataset_without_lance_suffix_and_pack_folder() {
        let dir = tempfile::tempdir().unwrap();
        let pack_root = dir.path();

        // Mix datasets with and without .lance suffix, plus non-Lance dir and JSON manifest.
        let slices_path = pack_root.join("sample_slices");
        let media_path = pack_root.join("multimodal_media.lance");
        let non_lance_dir = pack_root.join("heads");
        std::fs::create_dir_all(&non_lance_dir).unwrap();
        std::fs::write(pack_root.join("_COMMITTED.json"), "{}").unwrap();

        write_id_table(&slices_path, "media_id", &[1, 2, 3]).await;
        write_id_table(&media_path, "media_id", &[2, 3, 4]).await;

        let state = AppState::new();

        // 1. Direct open on a dataset WITHOUT .lance suffix succeeds without folder expansion.
        let slices_str = slices_path.to_str().unwrap();
        let (single, was_folder) = resolve_one_uri(&state, slices_str).await.unwrap();
        assert!(!was_folder);
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].0, slices_str);

        // 2. Folder expansion discovers both datasets regardless of suffix and skips non-Lance entries.
        let root_str = pack_root.to_str().unwrap();
        let (expanded, was_folder) = resolve_one_uri(&state, root_str).await.unwrap();
        assert!(was_folder);
        assert_eq!(expanded.len(), 2);

        let mut used = HashSet::new();
        let aliases: Vec<_> = expanded
            .iter()
            .map(|(uri, _)| derive_table_alias(uri, &mut used))
            .collect();
        assert_eq!(aliases, vec!["multimodal_media", "sample_slices"]);

        // 3. Connecting one dataset with sibling workspace_tables makes the other naturally SQL-queryable.
        let media_disc_id = expanded[0].1.discovery_id;
        let slices_disc_id = expanded[1].1.discovery_id;
        let connected_slices = connect(
            &state,
            ConnectRequest {
                discovery_id: slices_disc_id,
                reference: Some("main".to_string()),
                workspace_tables: vec![WorkspaceTableRef {
                    name: "multimodal_media".to_string(),
                    discovery_id: Some(media_disc_id),
                    reference: Some("main".to_string()),
                    source_connection_id: None,
                }],
            },
        )
        .await
        .unwrap();

        let conn = connected(&state, connected_slices.connection_id).unwrap();
        let df = namespace::prepare(
            &conn,
            "SELECT d.media_id FROM dataset d JOIN multimodal_media m ON d.media_id = m.media_id ORDER BY d.media_id",
            16,
        )
        .await
        .unwrap();
        let batches = df.collect().await.unwrap();
        let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(total_rows, 2);
    }

    #[test]
    fn derives_unique_valid_sql_aliases() {
        let mut used = HashSet::new();
        assert_eq!(
            derive_table_alias("s3://b/pack/sample_slices.lance", &mut used),
            "sample_slices"
        );
        assert_eq!(
            derive_table_alias("s3://b/pack2/sample_slices", &mut used),
            "sample_slices_2"
        );
        assert_eq!(
            derive_table_alias("s3://b/dataset.lance", &mut used),
            "dataset_table"
        );
        assert_eq!(
            derive_table_alias("s3://b/2026-My-Table/", &mut used),
            "t_2026_my_table"
        );
    }

    #[tokio::test]
    async fn resolves_checked_in_sample_pack_fixture() {
        let pack_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../testdata/sample_pack");
        let pack_uri = pack_root.to_string_lossy().into_owned();
        let state = AppState::new();
        let resolved = resolve(
            &state,
            ResolveRequest {
                uris: vec![pack_uri.clone()],
            },
        )
        .await
        .unwrap();
        assert_eq!(resolved.expanded_folders, vec![pack_uri]);
        let names: Vec<_> = resolved
            .datasets
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                "annotations_and_scores",
                "multimodal_media",
                "pretrain_lineage",
                "sample_slices",
            ]
        );

        let slices = resolved
            .datasets
            .iter()
            .find(|entry| entry.name == "sample_slices")
            .unwrap();
        let workspace_tables: Vec<_> = resolved
            .datasets
            .iter()
            .map(|entry| WorkspaceTableRef {
                name: entry.name.clone(),
                discovery_id: Some(entry.catalog.discovery_id),
                reference: Some("main".to_string()),
                source_connection_id: None,
            })
            .collect();
        let response = connect(
            &state,
            ConnectRequest {
                discovery_id: slices.catalog.discovery_id,
                reference: Some("main".to_string()),
                workspace_tables,
            },
        )
        .await
        .unwrap();
        let conn = connected(&state, response.connection_id).unwrap();
        let df = namespace::prepare(
            &conn,
            "SELECT s.canonical_id, l.source_name, a.quality_score \
             FROM sample_slices s \
             JOIN pretrain_lineage l ON s.part_id = l.part_id \
             JOIN annotations_and_scores a ON a.slice_ref = s.canonical_id \
             ORDER BY s.canonical_id",
            16,
        )
        .await
        .unwrap();
        let batches = df.collect().await.unwrap();
        let total_rows: usize = batches.iter().map(RecordBatch::num_rows).sum();
        assert_eq!(total_rows, 5);
    }
}
