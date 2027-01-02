#include <git2.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static napi_value failure(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

static napi_value git_failure(napi_env env) {
  const git_error *error = git_error_last();
  return failure(env, error ? error->message : "Native Git operation failed");
}

static char *argument(napi_env env, napi_value arg) {
  size_t size;
  if (napi_get_value_string_utf8(env, arg, NULL, 0, &size) != napi_ok)
    return NULL;
  char *value = malloc(size + 1);
  if (!value)
    return NULL;
  if (napi_get_value_string_utf8(env, arg, value, size + 1, NULL) != napi_ok ||
      strlen(value) != size) {
    free(value);
    return NULL;
  }
  return value;
}

static napi_value text(napi_env env, const char *str) {
  napi_value value = NULL;
  napi_create_string_utf8(env, str, NAPI_AUTO_LENGTH, &value);
  return value;
}

static napi_value oid_text(napi_env env, const git_oid *oid) {
  char hex[GIT_OID_HEXSZ + 1];
  git_oid_tostr(hex, sizeof hex, oid);
  return text(env, hex);
}

static napi_value missing(napi_env env) {
  napi_value value = NULL;
  napi_get_undefined(env, &value);
  return value;
}

static int commit_lookup(git_commit **out, git_repository *repo, const char *revision) {
  git_object *object = NULL;
  git_object *commit = NULL;
  int result = git_revparse_single(&object, repo, revision);
  if (!result)
    result = git_object_peel(&commit, object, GIT_OBJECT_COMMIT);
  git_object_free(object);
  *out = (git_commit *)commit;
  return result;
}

static napi_value root(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  const char *path = git_repository_workdir(repo);
  return path ? text(env, path) : failure(env, "Expected a Git working tree");
}

static napi_value branch(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  git_reference *ref = NULL;
  if (git_reference_lookup(&ref, repo, "HEAD") < 0)
    return git_failure(env);
  const char *target = git_reference_symbolic_target(ref);
  napi_value result = text(env, target && !strncmp(target, "refs/heads/", 11) ? target + 11 : "");
  git_reference_free(ref);
  return result;
}

static napi_value default_branch(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  git_reference *ref = NULL;
  if (git_reference_lookup(&ref, repo, "refs/remotes/origin/HEAD") < 0)
    return git_failure(env);
  const char *target = git_reference_symbolic_target(ref);
  napi_value result = target && !strncmp(target, "refs/remotes/origin/", 20)
    ? text(env, target + 20)
    : failure(env, "origin/HEAD must refer to an origin branch");
  git_reference_free(ref);
  return result;
}

static napi_value remote_url(napi_env env, git_repository *repo, const char **args) {
  git_remote *remote = NULL;
  if (git_remote_lookup(&remote, repo, args[0]) < 0)
    return git_failure(env);
  const char *url = git_remote_url(remote);
  napi_value result = url ? text(env, url) : failure(env, "Git remote URL is missing");
  git_remote_free(remote);
  return result;
}

static napi_value remote_urls(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  git_config *config = NULL;
  git_config_iterator *iterator = NULL;
  git_config_entry *entry = NULL;
  napi_value array = NULL;
  if (git_repository_config_snapshot(&config, repo) < 0 ||
      git_config_iterator_glob_new(&iterator, config, "^remote\\..*\\.url$") < 0) {
    array = git_failure(env);
  } else {
    napi_create_array(env, &array);
    uint32_t index = 0;
    int result;
    while ((result = git_config_next(&entry, iterator)) == 0) {
      if (entry->value)
        napi_set_element(env, array, index++, text(env, entry->value));
    }
    if (result != GIT_ITEROVER)
      array = git_failure(env);
  }
  git_config_iterator_free(iterator);
  git_config_free(config);
  return array;
}

static napi_value commit_id(napi_env env, git_repository *repo, const char **args) {
  git_commit *commit = NULL;
  if (commit_lookup(&commit, repo, args[0]) < 0)
    return git_failure(env);
  napi_value value = oid_text(env, git_commit_id(commit));
  git_commit_free(commit);
  return value;
}

static napi_value merge_base(napi_env env, git_repository *repo, const char **args) {
  git_oid base, first, second;
  if (git_oid_fromstr(&first, args[0]) < 0 || git_oid_fromstr(&second, args[1]) < 0 ||
      git_merge_base(&base, repo, &first, &second) < 0)
    return git_failure(env);
  return oid_text(env, &base);
}

static napi_value changed_paths(napi_env env, git_repository *repo, const char **args) {
  git_commit *base = NULL, *head = NULL;
  git_tree *before = NULL, *after = NULL;
  git_diff *diff = NULL;
  git_diff_options options;
  git_diff_options_init(&options, GIT_DIFF_OPTIONS_VERSION);
  options.ignore_submodules = GIT_SUBMODULE_IGNORE_NONE;
  napi_value value = NULL;
  if (commit_lookup(&base, repo, args[0]) < 0 || commit_lookup(&head, repo, args[1]) < 0 ||
      git_commit_tree(&before, base) < 0 || git_commit_tree(&after, head) < 0 ||
      git_diff_tree_to_tree(&diff, repo, before, after, &options) < 0) {
    value = git_failure(env);
  } else {
    napi_create_array(env, &value);
    size_t bytes = 0;
    for (size_t i = 0; i < git_diff_num_deltas(diff); i++) {
      const git_diff_delta *delta = git_diff_get_delta(diff, i);
      const char *path = delta->new_file.path;
      bytes += strlen(path) + 1;
      if (bytes > 1024 * 1024) {
        value = failure(env, "Git changed paths exceed the review limit");
        break;
      }
      napi_set_element(env, value, (uint32_t)i, text(env, path));
    }
  }
  git_diff_free(diff);
  git_tree_free(after);
  git_tree_free(before);
  git_commit_free(head);
  git_commit_free(base);
  return value;
}

static int blob_length(size_t *length, git_repository *repo, const git_oid *oid) {
  git_odb *database = NULL;
  git_object_t type;
  int result = git_repository_odb(&database, repo);
  if (!result)
    result = git_odb_read_header(length, &type, database, oid);
  git_odb_free(database);
  return result;
}

static napi_value committed_file(napi_env env, git_repository *repo, const char **args) {
  git_commit *commit = NULL;
  git_tree *tree = NULL;
  git_tree_entry *entry = NULL;
  git_blob *blob = NULL;
  napi_value value = NULL;
  if (commit_lookup(&commit, repo, args[0]) < 0 || git_commit_tree(&tree, commit) < 0) {
    value = git_failure(env);
    goto done;
  }
  int found = git_tree_entry_bypath(&entry, tree, args[1]);
  if (found == GIT_ENOTFOUND) {
    value = missing(env);
    goto done;
  }
  if (found < 0) {
    value = git_failure(env);
    goto done;
  }
  napi_create_object(env, &value);
  git_filemode_t mode = git_tree_entry_filemode(entry);
  napi_value regular;
  napi_get_boolean(env, mode == GIT_FILEMODE_BLOB || mode == GIT_FILEMODE_BLOB_EXECUTABLE, &regular);
  napi_set_named_property(env, value, "regular", regular);
  if (git_tree_entry_type(entry) == GIT_OBJECT_BLOB) {
    const git_oid *oid = git_tree_entry_id(entry);
    size_t length;
    if (blob_length(&length, repo, oid) < 0) {
      value = git_failure(env);
      goto done;
    }
    size_t limit = !strcmp(args[2], "intake") ? 16 * 1024 : 1024 * 1024;
    if (length <= limit) {
      if (git_blob_lookup(&blob, repo, oid) < 0) {
        value = git_failure(env);
        goto done;
      }
      napi_value contents;
      napi_create_string_utf8(env, length ? git_blob_rawcontent(blob) : "", length, &contents);
      napi_set_named_property(env, value, "contents", contents);
    }
  }
done:
  git_blob_free(blob);
  git_tree_entry_free(entry);
  git_tree_free(tree);
  git_commit_free(commit);
  return value;
}

static napi_value common_dir(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  return text(env, git_repository_commondir(repo));
}

static napi_value metadata_path(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  return text(env, git_repository_path(repo));
}

static napi_value index_entries(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  git_index *index = NULL;
  if (git_repository_index(&index, repo) < 0)
    return git_failure(env);
  napi_value array;
  napi_create_array(env, &array);
  size_t count = git_index_entrycount(index);
  if (count > 20000) {
    git_index_free(index);
    return missing(env);
  }
  size_t bytes = 0;
  for (size_t i = 0; i < count; i++) {
    const git_index_entry *entry = git_index_get_byindex(index, i);
    bytes += strlen(entry->path) + 64;
    if (bytes > 2 * 1024 * 1024) {
      git_index_free(index);
      return failure(env, "Git index exceeds the evidence byte limit");
    }
    napi_value item, stage, regular;
    napi_create_object(env, &item);
    napi_create_uint32(env, (uint32_t)git_index_entry_stage(entry), &stage);
    napi_get_boolean(env, entry->mode == GIT_FILEMODE_BLOB || entry->mode == GIT_FILEMODE_BLOB_EXECUTABLE, &regular);
    napi_set_named_property(env, item, "path", text(env, entry->path));
    napi_set_named_property(env, item, "oid", oid_text(env, &entry->id));
    napi_set_named_property(env, item, "stage", stage);
    napi_set_named_property(env, item, "regular", regular);
    napi_set_element(env, array, (uint32_t)i, item);
  }
  git_index_free(index);
  return array;
}

static napi_value status_paths(napi_env env, git_repository *repo, const char **args) {
  git_status_options options;
  git_status_options_init(&options, GIT_STATUS_OPTIONS_VERSION);
  options.flags = GIT_STATUS_OPT_INCLUDE_UNTRACKED | GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS;
  bool check_filters = !strcmp(args[0], "check-filters");
  git_status_list *status = NULL;
  if (git_status_list_new(&status, repo, &options) < 0)
    return git_failure(env);
  napi_value array;
  napi_create_array(env, &array);
  for (size_t i = 0; i < git_status_list_entrycount(status); i++) {
    const git_status_entry *entry = git_status_byindex(status, i);
    const git_diff_delta *delta = entry->index_to_workdir ? entry->index_to_workdir : entry->head_to_index;
    const char *path = delta->new_file.path;
    if (check_filters) {
      const char *filter = NULL;
      if (git_attr_get(&filter, repo, GIT_ATTR_CHECK_FILE_THEN_INDEX, path, "filter") < 0) {
        array = git_failure(env);
        break;
      }
      if (!GIT_ATTR_IS_UNSPECIFIED(filter) && !GIT_ATTR_IS_FALSE(filter)) {
        array = failure(env, "Issue commits with content filters require a sandboxed repository-specific adapter");
        break;
      }
    }
    napi_set_element(env, array, (uint32_t)i, text(env, path));
  }
  git_status_list_free(status);
  return array;
}

static napi_value stage(napi_env env, git_repository *repo, const char **args) {
  git_index *index = NULL;
  if (git_repository_index(&index, repo) < 0)
    return git_failure(env);
  int result;
  if (!strcmp(args[0], "")) {
    result = git_index_update_all(index, NULL, NULL, NULL);
    if (!result)
      result = git_index_add_all(index, NULL, GIT_INDEX_ADD_DEFAULT, NULL, NULL);
  } else {
    result = git_index_add_bypath(index, args[0]);
  }
  if (!result)
    result = git_index_write(index);
  git_index_free(index);
  return result < 0 ? git_failure(env) : missing(env);
}

typedef struct {
  git_repository *repo;
  const git_commit **items;
  size_t count;
} commit_parents;

static int append_parent(commit_parents *parents, git_commit *commit) {
  const git_commit **items = realloc(parents->items, (parents->count + 1) * sizeof *items);
  if (!items) {
    git_commit_free(commit);
    return GIT_EUSER;
  }
  parents->items = items;
  parents->items[parents->count++] = commit;
  return 0;
}

static int append_merge_parent(const git_oid *oid, void *payload) {
  commit_parents *parents = payload;
  git_commit *commit = NULL;
  int result = git_commit_lookup(&commit, parents->repo, oid);
  return result < 0 ? result : append_parent(parents, commit);
}

static napi_value require_idle(napi_env env, git_repository *repo, const char **args) {
  (void)args;
  return git_repository_state(repo) == GIT_REPOSITORY_STATE_NONE
    ? missing(env) : failure(env, "Finish the in-progress Git operation before continuing");
}

static napi_value new_commit(napi_env env, git_repository *repo, const char **args) {
  git_index *index = NULL;
  git_tree *tree = NULL;
  git_commit *head = NULL;
  commit_parents parents = { .repo = repo };
  git_signature *identity = NULL;
  git_oid tree_id, oid;
  napi_value value = NULL;
  int state = git_repository_state(repo);
  bool merge = state == GIT_REPOSITORY_STATE_MERGE;
  if (state != GIT_REPOSITORY_STATE_NONE && !merge)
    return failure(env, "Finish the in-progress Git operation before committing");
  int result = commit_lookup(&head, repo, "HEAD");
  if (!result) {
    if (append_parent(&parents, head) < 0) {
      value = failure(env, "Unable to allocate Git commit parents");
      goto done;
    }
  } else if (git_repository_head_unborn(repo) != 1) {
    value = git_failure(env);
    goto done;
  }
  if (merge && (git_repository_mergehead_foreach(repo, append_merge_parent, &parents) < 0 ||
                parents.count < 2)) {
    value = git_failure(env);
    goto done;
  }
  result = !strcmp(args[1], "") ? git_signature_default(&identity, repo)
                                 : git_signature_now(&identity, args[1], args[2]);
  if (result < 0 || git_repository_index(&index, repo) < 0 ||
      git_index_write_tree(&tree_id, index) < 0 || git_tree_lookup(&tree, repo, &tree_id) < 0) {
    value = git_failure(env);
    goto done;
  }
  if (parents.count == 1 && git_oid_equal(&tree_id, git_commit_tree_id(head))) {
    value = failure(env, "There are no staged changes to commit");
    goto done;
  }
  if (git_commit_create(&oid, repo, "HEAD", identity, identity, NULL, args[0], tree,
                        parents.count, parents.items) < 0) {
    value = git_failure(env);
    goto done;
  }
  if (merge && git_repository_state_cleanup(repo) < 0) {
    value = git_failure(env);
    goto done;
  }
  value = oid_text(env, &oid);
done:
  git_signature_free(identity);
  for (size_t i = 0; i < parents.count; i++)
    git_commit_free((git_commit *)parents.items[i]);
  free(parents.items);
  git_tree_free(tree);
  git_index_free(index);
  return value;
}

static napi_value create_branch(napi_env env, git_repository *repo, const char **args) {
  git_commit *head = NULL;
  git_reference *ref = NULL;
  int result = commit_lookup(&head, repo, "HEAD");
  if (!result)
    result = git_branch_create(&ref, repo, args[0], head, 0);
  git_reference_free(ref);
  git_commit_free(head);
  return result < 0 ? git_failure(env) : missing(env);
}

static napi_value checkout(napi_env env, git_repository *repo, const char **args) {
  git_commit *commit = NULL;
  git_checkout_options options;
  git_checkout_options_init(&options, GIT_CHECKOUT_OPTIONS_VERSION);
  options.checkout_strategy = GIT_CHECKOUT_SAFE;
  int result = commit_lookup(&commit, repo, args[0]);
  if (!result)
    result = git_checkout_tree(repo, (git_object *)commit, &options);
  if (!result) {
    result = !strncmp(args[0], "refs/heads/", 11) ? git_repository_set_head(repo, args[0])
                                                 : git_repository_set_head_detached(repo, git_commit_id(commit));
  }
  git_commit_free(commit);
  return result < 0 ? git_failure(env) : missing(env);
}

static napi_value conflicts(napi_env env, git_repository *repo, const char **args) {
  git_index *index = NULL;
  git_index_conflict_iterator *iterator = NULL;
  const git_index_entry *base, *ours, *theirs;
  if (git_repository_index(&index, repo) < 0)
    return git_failure(env);
  napi_value value = NULL;
  if (!args[0]) {
    if (git_index_conflict_iterator_new(&iterator, index) < 0) {
      value = git_failure(env);
    } else {
      napi_create_array(env, &value);
      uint32_t i = 0;
      int result;
      while ((result = git_index_conflict_next(&base, &ours, &theirs, iterator)) == 0) {
        const git_index_entry *entry = ours ? ours : (theirs ? theirs : base);
        napi_set_element(env, value, i++, text(env, entry->path));
      }
      if (result != GIT_ITEROVER)
        value = git_failure(env);
    }
  } else {
    int result = git_index_conflict_get(&base, &ours, &theirs, index, args[0]);
    if (result == GIT_ENOTFOUND) {
      napi_create_object(env, &value);
    } else if (result < 0) {
      value = git_failure(env);
    } else {
      const git_index_entry *entries[] = {base, ours, theirs};
      const char *sides[] = {"base", "target", "replayed"};
      napi_create_object(env, &value);
      for (size_t i = 0; i < 3; i++) {
        const git_index_entry *entry = entries[i];
        if (entry && (entry->mode == GIT_FILEMODE_BLOB || entry->mode == GIT_FILEMODE_BLOB_EXECUTABLE))
          napi_set_named_property(env, value, sides[i], oid_text(env, &entry->id));
      }
    }
  }
  git_index_conflict_iterator_free(iterator);
  git_index_free(index);
  return value;
}

static napi_value tracked(napi_env env, git_repository *repo, const char **args) {
  git_index *index = NULL;
  if (git_repository_index(&index, repo) < 0)
    return git_failure(env);
  bool found = git_index_get_bypath(index, args[0], 0) != NULL || git_index_get_bypath(index, args[0], 1) != NULL ||
               git_index_get_bypath(index, args[0], 2) != NULL || git_index_get_bypath(index, args[0], 3) != NULL;
  git_index_free(index);
  napi_value value;
  napi_get_boolean(env, found, &value);
  return value;
}

static napi_value blob_bytes(napi_env env, git_repository *repo, const char **args) {
  git_oid oid;
  git_blob *blob = NULL;
  size_t length;
  if (git_oid_fromstr(&oid, args[0]) < 0 || blob_length(&length, repo, &oid) < 0)
    return git_failure(env);
  if (length > (!strcmp(args[1], "evidence") ? 64 : 256) * 1024)
    return missing(env);
  if (git_blob_lookup(&blob, repo, &oid) < 0)
    return git_failure(env);
  napi_value value;
  const void *data = length ? git_blob_rawcontent(blob) : "";
  napi_create_buffer_copy(env, length, data, NULL, &value);
  git_blob_free(blob);
  return value;
}

static napi_value ancestor(napi_env env, git_repository *repo, const char **args) {
  git_commit *base = NULL, *head = NULL;
  int result = commit_lookup(&base, repo, args[0]);
  if (!result)
    result = commit_lookup(&head, repo, args[1]);
  if (!result) {
    const git_oid *left = git_commit_id(base), *right = git_commit_id(head);
    result = git_oid_equal(left, right) ? 1 : git_graph_descendant_of(repo, right, left);
  }
  git_commit_free(head);
  git_commit_free(base);
  if (result < 0)
    return git_failure(env);
  napi_value value;
  napi_get_boolean(env, result != 0, &value);
  return value;
}

static napi_value reject_merges(napi_env env, git_repository *repo, const char **args) {
  git_revwalk *walk = NULL;
  git_oid base, head, oid;
  napi_value value = missing(env);
  int result;
  if ((result = git_oid_fromstr(&base, args[0])) < 0 || (result = git_oid_fromstr(&head, args[1])) < 0 ||
      (result = git_revwalk_new(&walk, repo)) < 0 || (result = git_revwalk_push(walk, &head)) < 0 ||
      (result = git_revwalk_hide(walk, &base)) < 0) {
    value = git_failure(env);
    goto done;
  }
  while ((result = git_revwalk_next(&oid, walk)) == 0) {
    git_commit *commit = NULL;
    if (git_commit_lookup(&commit, repo, &oid) < 0) {
      value = git_failure(env);
      goto done;
    }
    unsigned parents = git_commit_parentcount(commit);
    git_commit_free(commit);
    if (parents > 1) {
      value = failure(env, "Source contains merge commits; explicit merge-preserving repair is required");
      goto done;
    }
  }
  if (result != GIT_ITEROVER)
    value = git_failure(env);
done:
  git_revwalk_free(walk);
  return value;
}

static int preserve_empty_commit(git_repository *repo, git_rebase *rebase,
                                 const git_signature *committer) {
  git_commit *original = NULL, *original_parent = NULL, *head = NULL;
  git_tree *tree = NULL;
  git_oid created;
  size_t current = git_rebase_operation_current(rebase);
  const git_rebase_operation *op = git_rebase_operation_byindex(rebase, current);
  if (!op)
    return GIT_ENOTFOUND;

  int result = git_commit_lookup(&original, repo, &op->id);
  if (result < 0 || git_commit_parentcount(original) != 1)
    goto done;
  result = git_commit_parent(&original_parent, original, 0);
  if (result < 0 || !git_oid_equal(git_commit_tree_id(original), git_commit_tree_id(original_parent)))
    goto done;

  // libgit2 also reports EAPPLIED for commits that started empty. Only
  // commits made empty by replay should be dropped from this detached repair.
  if ((result = commit_lookup(&head, repo, "HEAD")) < 0 ||
      (result = git_commit_tree(&tree, head)) < 0)
    goto done;
  const git_commit *parents[] = {head};
  result = git_commit_create(&created, repo, "HEAD", git_commit_author(original), committer,
                             git_commit_message_encoding(original), git_commit_message(original),
                             tree, 1, parents);
done:
  git_tree_free(tree);
  git_commit_free(head);
  git_commit_free(original_parent);
  git_commit_free(original);
  return result;
}

static napi_value replay(napi_env env, git_repository *repo, const char **args) {
  git_rebase *rebase = NULL;
  git_annotated_commit *base = NULL;
  git_rebase_operation *op = NULL;
  git_signature *signature = NULL;
  git_rebase_options options;
  git_rebase_options_init(&options, GIT_REBASE_OPTIONS_VERSION);
  git_oid target, commit;
  napi_value value = NULL;
  if ((!strcmp(args[1], "") ? git_signature_default(&signature, repo) :
      git_signature_now(&signature, args[1], args[2])) < 0)
    return git_failure(env);
  bool continuing = !strcmp(args[0], "");
  int result;
  if (continuing) {
    result = git_rebase_open(&rebase, repo, &options);
  } else {
    result = git_oid_fromstr(&target, args[0]);
    if (!result)
      result = git_annotated_commit_lookup(&base, repo, &target);
    if (!result)
      result = git_rebase_init(&rebase, repo, NULL, base, NULL, &options);
  }
  if (result < 0) {
    value = git_failure(env);
    goto done;
  }
  do {
    if (!continuing) {
      result = git_rebase_next(&op, rebase);
      if (result == GIT_ITEROVER) {
        value = git_rebase_finish(rebase, signature) < 0 ? git_failure(env) : missing(env);
        goto done;
      }
      if (result < 0) {
        value = git_failure(env);
        goto done;
      }
    }
    continuing = false;
    result = git_rebase_commit(&commit, rebase, NULL, signature, NULL, NULL);
    if (result == GIT_EAPPLIED)
      result = preserve_empty_commit(repo, rebase, signature);
    if (result == GIT_EUNMERGED) {
      const char *all[] = {NULL};
      value = conflicts(env, repo, all);
      goto done;
    }
  } while (!result);
  value = git_failure(env);
done:
  git_annotated_commit_free(base);
  git_rebase_free(rebase);
  git_signature_free(signature);
  return value;
}

static napi_value merge_fixture(napi_env env, git_repository *repo, const char **args) {
  git_oid oid;
  git_annotated_commit *head = NULL;
  git_merge_options merge;
  git_checkout_options checkout_opts;
  git_merge_options_init(&merge, GIT_MERGE_OPTIONS_VERSION);
  git_checkout_options_init(&checkout_opts, GIT_CHECKOUT_OPTIONS_VERSION);
  checkout_opts.checkout_strategy = GIT_CHECKOUT_SAFE | GIT_CHECKOUT_ALLOW_CONFLICTS;
  int result = git_oid_fromstr(&oid, args[0]);
  if (!result)
    result = git_annotated_commit_lookup(&head, repo, &oid);
  if (!result) {
    const git_annotated_commit *heads[] = {head};
    result = git_merge(repo, heads, 1, &merge, &checkout_opts);
  }
  git_annotated_commit_free(head);
  return result < 0 ? git_failure(env) : missing(env);
}

static napi_value initialize(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value values[2];
  napi_get_cb_info(env, info, &count, values, NULL, NULL);
  if (count != 2)
    return failure(env, "Expected a Git repository path and initial branch");
  char *path = argument(env, values[0]), *name = argument(env, values[1]);
  git_repository *repo = NULL;
  git_repository_init_options options;
  git_repository_init_options_init(&options, GIT_REPOSITORY_INIT_OPTIONS_VERSION);
  options.flags = GIT_REPOSITORY_INIT_NO_REINIT;
  options.initial_head = name;
  napi_value result = path && name && git_repository_init_ext(&repo, path, &options) == 0
    ? missing(env) : git_failure(env);
  git_repository_free(repo);
  free(name);
  free(path);
  return result;
}

static napi_value merge_text(napi_env env, napi_callback_info info) {
  size_t count = 3;
  napi_value values[3];
  napi_get_cb_info(env, info, &count, values, NULL, NULL);
  if (count != 3)
    return failure(env, "Expected three text versions to merge");
  char *strings[3] = {0};
  git_merge_file_input inputs[3];
  git_merge_file_result output = {0};
  napi_value value = NULL;
  for (size_t i = 0; i < 3; i++) {
    strings[i] = argument(env, values[i]);
    if (!strings[i]) {
      value = failure(env, "Expected text versions without NUL bytes");
      goto done;
    }
    git_merge_file_input_init(&inputs[i], GIT_MERGE_FILE_INPUT_VERSION);
    inputs[i].ptr = strings[i];
    inputs[i].size = strlen(strings[i]);
  }
  if (git_merge_file(&output, &inputs[0], &inputs[1], &inputs[2], NULL) < 0) {
    value = git_failure(env);
  } else if (!output.automergeable) {
    value = missing(env);
  } else {
    napi_create_string_utf8(env, output.ptr, output.len, &value);
  }
done:
  git_merge_file_result_free(&output);
  for (size_t i = 0; i < 3; i++)
    free(strings[i]);
  return value;
}

static napi_value version(napi_env env, napi_callback_info info) {
  (void)info;
  int major, minor, patch;
  char buffer[64];
  if (git_libgit2_version(&major, &minor, &patch) < 0)
    return git_failure(env);
  snprintf(buffer, sizeof buffer, "libgit2 %d.%d.%d", major, minor, patch);
  return text(env, buffer);
}

typedef napi_value (*repository_operation)(napi_env, git_repository *, const char **);

typedef struct {
  const char *name;
  size_t arguments;
  repository_operation call;
  unsigned int flags;
} operation;

static napi_value call_repository(napi_env env, napi_callback_info info) {
  size_t count = 5;
  napi_value values[5];
  void *data = NULL;
  if (napi_get_cb_info(env, info, &count, values, NULL, &data) != napi_ok)
    return failure(env, "Cannot read native Git arguments");
  const operation *op = data;
  if (count != op->arguments + 1)
    return failure(env, "Wrong number of native Git arguments");
  char *path = argument(env, values[0]);
  const char *args[4] = {0};
  git_repository *repo = NULL;
  napi_value result = NULL;
  if (!path)
    return failure(env, "Expected a Git repository path");
  for (size_t i = 0; i < op->arguments; i++) {
    args[i] = argument(env, values[i + 1]);
    if (!args[i]) {
      result = failure(env, "Expected a native Git string argument");
      goto done;
    }
  }
  if (git_repository_open_ext(&repo, path, op->flags, NULL) < 0)
    result = git_failure(env);
  else
    result = op->call(env, repo, args);
done:
  git_repository_free(repo);
  free(path);
  for (size_t i = 0; i < op->arguments; i++)
    free((void *)args[i]);
  return result;
}

static napi_value valid_branch(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value value;
  napi_get_cb_info(env, info, &count, &value, NULL, NULL);
  char *name = count == 1 ? argument(env, value) : NULL;
  if (!name)
    return failure(env, "Expected a Git branch name");
  int valid = 0;
  int result = git_branch_name_is_valid(&valid, name);
  free(name);
  if (result < 0)
    return git_failure(env);
  napi_get_boolean(env, valid != 0, &value);
  return value;
}

typedef struct {
  napi_async_work work;
  napi_deferred promise;
  napi_ref cancellation;
  unsigned char *cancelled;
  char *operation, *path, *url, *first, *second, *expected, *token;
  char error[512];
  char head[GIT_OID_HEXSZ + 1];
  bool credentials_used;
} network_request;

static bool cancelled(const network_request *request) {
  return __atomic_load_n(request->cancelled, __ATOMIC_RELAXED) != 0;
}

static int authenticate(git_credential **out, const char *url, const char *username,
                        unsigned int allowed, void *payload) {
  network_request *request = payload;
  if (cancelled(request) || request->credentials_used)
    return GIT_EUSER;
  request->credentials_used = true;
  if ((allowed & GIT_CREDENTIAL_USERPASS_PLAINTEXT) && request->token[0] &&
      !strncmp(url, "https://github.com/", 19))
    return git_credential_userpass_plaintext_new(out, "x-access-token", request->token);
  if ((allowed & GIT_CREDENTIAL_SSH_KEY) && username)
    return git_credential_ssh_key_from_agent(out, username);
  return GIT_PASSTHROUGH;
}

static int transfer_progress(const git_indexer_progress *stats, void *payload) {
  (void)stats;
  return cancelled(payload) ? GIT_EUSER : 0;
}

static int upload_progress(unsigned int current, unsigned int total, size_t bytes, void *payload) {
  (void)current; (void)total; (void)bytes;
  return cancelled(payload) ? GIT_EUSER : 0;
}

static int sideband_progress(const char *str, int length, void *payload) {
  (void)str; (void)length;
  return cancelled(payload) ? GIT_EUSER : 0;
}

static int negotiate(const git_push_update **updates, size_t count, void *payload) {
  network_request *request = payload;
  if (cancelled(request))
    return GIT_EUSER;
  if (request->expected[0] == '\0')
    return 0;
  git_oid expected;
  if (git_oid_fromstr(&expected, request->expected) < 0 || count != 1 ||
      !git_oid_equal(&updates[0]->src, &expected)) {
    snprintf(request->error, sizeof request->error, "Source branch moved before push (Git lease rejected)");
    return GIT_EUSER;
  }
  return 0;
}

static int push_status(const char *ref, const char *message, void *payload) {
  (void)ref;
  network_request *request = payload;
  if (!message)
    return 0;
  snprintf(request->error, sizeof request->error, "Git push rejected: %.400s", message);
  return GIT_EUSER;
}

static void network_callbacks(git_remote_callbacks *callbacks, network_request *request) {
  callbacks->payload = request;
  callbacks->credentials = authenticate;
  callbacks->transfer_progress = transfer_progress;
  callbacks->push_transfer_progress = upload_progress;
  callbacks->push_negotiation = negotiate;
  callbacks->push_update_reference = push_status;
  callbacks->sideband_progress = sideband_progress;
}

static int require_fetch_sources(git_remote *remote, const git_strarray *refs, network_request *request) {
  const git_remote_head **heads;
  size_t count;
  int result = git_remote_ls(&heads, &count, remote);
  if (result < 0)
    return result;
  for (size_t i = 0; i < refs->count; i++) {
    const char *source = refs->strings[i];
    if (source[0] == '+')
      source++;
    const char *separator = strchr(source, ':');
    if (!separator)
      return GIT_EINVALIDSPEC;
    size_t size = (size_t)(separator - source);
    bool found = false;
    for (size_t j = 0; j < count; j++) {
      if (strlen(heads[j]->name) == size && !memcmp(heads[j]->name, source, size)) {
        found = true;
        break;
      }
    }
    if (!found) {
      snprintf(request->error, sizeof request->error, "Requested branch is missing from remote: %.*s",
               (int)(size < 400 ? size : 400), source);
      return GIT_ENOTFOUND;
    }
  }
  return 0;
}

static int perform_network(git_remote *remote, network_request *request) {
  if (!strcmp(request->operation, "fetch")) {
    git_fetch_options options;
    git_fetch_options_init(&options, GIT_FETCH_OPTIONS_VERSION);
    options.proxy_opts.type = GIT_PROXY_AUTO;
    options.download_tags = GIT_REMOTE_DOWNLOAD_TAGS_NONE;
    options.update_fetchhead = 0;
    network_callbacks(&options.callbacks, request);
    char *specs[] = {request->first, request->second};
    git_strarray refs = {specs, request->second[0] ? 2 : 1};
    int result = git_remote_connect(remote, GIT_DIRECTION_FETCH, &options.callbacks, &options.proxy_opts, NULL);
    if (!result)
      result = require_fetch_sources(remote, &refs, request);
    if (!result)
      result = git_remote_fetch(remote, &refs, &options, NULL);
    return result;
  }
  if (!strcmp(request->operation, "push")) {
    git_push_options options;
    git_push_options_init(&options, GIT_PUSH_OPTIONS_VERSION);
    options.proxy_opts.type = GIT_PROXY_AUTO;
    network_callbacks(&options.callbacks, request);
    git_strarray refs = {&request->first, 1};
    return git_remote_push(remote, &refs, &options);
  }
  if (!strcmp(request->operation, "remoteHead")) {
    git_remote_callbacks callbacks;
    git_remote_init_callbacks(&callbacks, GIT_REMOTE_CALLBACKS_VERSION);
    network_callbacks(&callbacks, request);
    git_proxy_options proxy;
    git_proxy_options_init(&proxy, GIT_PROXY_OPTIONS_VERSION);
    proxy.type = GIT_PROXY_AUTO;
    const git_remote_head **heads;
    size_t count;
    int result = git_remote_connect(remote, GIT_DIRECTION_FETCH, &callbacks, &proxy, NULL);
    if (!result)
      result = git_remote_ls(&heads, &count, remote);
    if (!result) {
      for (size_t i = 0; i < count; i++) {
        if (!strcmp(request->first, heads[i]->name)) {
          git_oid_tostr(request->head, sizeof request->head, &heads[i]->oid);
          break;
        }
      }
    }
    return result;
  }
  return GIT_EINVALID;
}

static int push_local_with_lease(git_repository *source, network_request *request) {
  git_repository *destination = NULL;
  git_packbuilder *pack = NULL;
  git_revwalk *walk = NULL;
  git_reference *ref = NULL;
  git_buf objects = GIT_BUF_INIT;
  git_oid expected, current, head;
  const char *separator = strchr(request->first, ':');
  const char *target = separator ? separator + 1 : "";
  int result = GIT_EINVALID;
  if (!separator || request->first[0] != '+' || separator - request->first != GIT_OID_HEXSZ + 1 ||
      strncmp(target, "refs/heads/", 11)) {
    snprintf(request->error, sizeof request->error, "Invalid local Git lease refspec");
    goto done;
  }
  if ((result = git_oid_fromstrn(&head, request->first + 1, GIT_OID_HEXSZ)) < 0 ||
      (result = git_oid_fromstr(&expected, request->expected)) < 0 ||
      (result = git_repository_open_bare(&destination, request->url)) < 0)
    goto done;
  result = git_reference_name_to_id(&current, destination, target);
  if (result == GIT_ENOTFOUND || (!result && !git_oid_equal(&current, &expected))) {
    result = GIT_EMODIFIED;
    goto done;
  }
  if (result < 0)
    goto done;
  if ((result = git_repository_item_path(&objects, destination, GIT_REPOSITORY_ITEM_OBJECTS)) < 0 ||
      (result = git_buf_grow(&objects, objects.size + sizeof("/pack"))) < 0)
    goto done;
  strcat(objects.ptr, "/pack");
  if ((result = git_packbuilder_new(&pack, source)) < 0 ||
      (result = git_revwalk_new(&walk, source)) < 0 ||
      (result = git_revwalk_push(walk, &head)) < 0 ||
      (result = git_revwalk_hide(walk, &expected)) < 0 ||
      (result = git_packbuilder_insert_walk(pack, walk)) < 0 ||
      (result = git_packbuilder_write(pack, objects.ptr, 0, transfer_progress, request)) < 0)
    goto done;

  // The local libgit2 transport applies forced updates without comparing the old OID.
  result = cancelled(request) ? GIT_EUSER
    : git_reference_create_matching(&ref, destination, target, &head, 1, &expected, "push from Publisher");
done:
  if (result == GIT_EMODIFIED)
    snprintf(request->error, sizeof request->error, "Source branch moved before push (Git lease rejected)");
  git_reference_free(ref);
  git_buf_dispose(&objects);
  git_revwalk_free(walk);
  git_packbuilder_free(pack);
  git_repository_free(destination);
  return result;
}

static void execute_network(napi_env env, void *data) {
  (void)env;
  network_request *request = data;
  git_repository *repo = NULL;
  git_remote *remote = NULL;
  int result = GIT_EUSER;
  if (!cancelled(request)) {
    result = git_repository_open_ext(&repo, request->path, GIT_REPOSITORY_OPEN_NO_SEARCH, NULL);
    if (!result && !strcmp(request->operation, "push") && request->expected[0] && request->url[0] == '/') {
      result = push_local_with_lease(repo, request);
    } else if (!result) {
      git_remote_create_options options;
      git_remote_create_options_init(&options, GIT_REMOTE_CREATE_OPTIONS_VERSION);
      options.repository = repo;
      // Preserve the effective URL used to choose the atomic local lease path.
      options.flags = GIT_REMOTE_CREATE_SKIP_INSTEADOF;
      result = git_remote_create_with_opts(&remote, request->url, &options);
      if (!result)
        result = perform_network(remote, request);
    }
  }
  if (result < 0 && !request->error[0]) {
    const git_error *error = git_error_last();
    const char *detail = cancelled(request) ? "Git operation cancelled"
                      : (error ? error->message : "Native Git network operation failed");
    snprintf(request->error, sizeof request->error, "%s", detail);
  }
  git_remote_free(remote);
  git_repository_free(repo);
}

static void free_request(napi_env env, network_request *request) {
  if (request->cancellation)
    napi_delete_reference(env, request->cancellation);
  if (request->work)
    napi_delete_async_work(env, request->work);
  free(request->operation);
  free(request->path);
  free(request->url);
  free(request->first);
  free(request->second);
  free(request->expected);
  free(request->token);
  free(request);
}

static void complete_network(napi_env env, napi_status status, void *data) {
  network_request *request = data;
  if (status != napi_ok || request->error[0]) {
    napi_value message = text(env, request->error[0] ? request->error : "Native Git network operation cancelled");
    napi_value error;
    napi_create_error(env, NULL, message, &error);
    napi_reject_deferred(env, request->promise, error);
  } else {
    napi_resolve_deferred(env, request->promise, text(env, request->head));
  }
  free_request(env, request);
}

static napi_value network(napi_env env, napi_callback_info info) {
  size_t count = 8;
  napi_value values[8];
  napi_get_cb_info(env, info, &count, values, NULL, NULL);
  if (count != 8)
    return failure(env, "Invalid native Git network request");
  network_request *request = calloc(1, sizeof *request);
  if (!request)
    return failure(env, "Unable to allocate native Git network request");
  char **fields[] = {&request->operation, &request->path, &request->url, &request->first,
                    &request->second, &request->expected, &request->token};
  for (size_t i = 0; i < sizeof fields / sizeof *fields; i++) {
    *fields[i] = argument(env, values[i]);
    if (!*fields[i]) {
      free_request(env, request);
      return failure(env, "Invalid native Git network argument");
    }
  }
  size_t bytes;
  void *flag;
  napi_value promise;
  if (napi_get_buffer_info(env, values[7], &flag, &bytes) != napi_ok || bytes != 1 ||
      napi_create_reference(env, values[7], 1, &request->cancellation) != napi_ok ||
      napi_create_promise(env, &request->promise, &promise) != napi_ok) {
    free_request(env, request);
    return failure(env, "Invalid native Git cancellation buffer");
  }
  request->cancelled = flag;
  if (napi_create_async_work(env, NULL, text(env, "Publisher Git transport"), execute_network, complete_network,
                             request, &request->work) != napi_ok ||
      napi_queue_async_work(env, request->work) != napi_ok) {
    free_request(env, request);
    return failure(env, "Unable to schedule native Git network request");
  }
  return promise;
}

NAPI_MODULE_INIT() {
  if (git_libgit2_init() < 0)
    return git_failure(env);
  git_libgit2_opts(GIT_OPT_SET_SERVER_CONNECT_TIMEOUT, 15000);
  git_libgit2_opts(GIT_OPT_SET_SERVER_TIMEOUT, 30000);
  static operation operations[] = {
    {"metadataPath", 0, metadata_path, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"indexEntries", 0, index_entries, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"commonDir", 0, common_dir, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"statusPaths", 1, status_paths, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"stage", 1, stage, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"newCommit", 3, new_commit, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"requireIdle", 0, require_idle, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"createBranch", 1, create_branch, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"checkout", 1, checkout, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"conflictPaths", 0, conflicts, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"conflictBlobs", 1, conflicts, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"tracked", 1, tracked, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"blobBytes", 2, blob_bytes, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"isAncestor", 2, ancestor, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"rejectMerges", 2, reject_merges, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"rebase", 3, replay, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"mergeFixture", 1, merge_fixture, GIT_REPOSITORY_OPEN_NO_SEARCH},
    {"root", 0, root, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"branch", 0, branch, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"defaultBranch", 0, default_branch, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"remoteUrl", 1, remote_url, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"remoteUrls", 0, remote_urls, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"commit", 1, commit_id, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"mergeBase", 2, merge_base, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"changedPaths", 2, changed_paths, GIT_REPOSITORY_OPEN_CROSS_FS},
    {"committedFile", 3, committed_file, GIT_REPOSITORY_OPEN_CROSS_FS},
  };
  for (size_t i = 0; i < sizeof operations / sizeof *operations; i++) {
    napi_value function;
    operation *op = &operations[i];
    napi_create_function(env, op->name, NAPI_AUTO_LENGTH, call_repository, op, &function);
    napi_set_named_property(env, exports, op->name, function);
  }
  napi_value function;
  napi_create_function(env, "validBranch", NAPI_AUTO_LENGTH, valid_branch, NULL, &function);
  napi_set_named_property(env, exports, "validBranch", function);
  napi_create_function(env, "initialize", NAPI_AUTO_LENGTH, initialize, NULL, &function);
  napi_set_named_property(env, exports, "initialize", function);
  napi_create_function(env, "mergeText", NAPI_AUTO_LENGTH, merge_text, NULL, &function);
  napi_set_named_property(env, exports, "mergeText", function);
  napi_create_function(env, "version", NAPI_AUTO_LENGTH, version, NULL, &function);
  napi_set_named_property(env, exports, "version", function);
  napi_create_function(env, "network", NAPI_AUTO_LENGTH, network, NULL, &function);
  napi_set_named_property(env, exports, "network", function);
  return exports;
}
