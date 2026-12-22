class CurationTransformError(RuntimeError):
    # The failed job's public error code (tasks._public_failure). Older
    # jobs keep "curation_failed" for every subclass.
    code = "curation_failed"


class OutputNameExistsError(CurationTransformError):
    """The output name already holds a dataset or export with other contents."""

    code = "output_name_exists"


class DeliveryDestinationExistsError(CurationTransformError):
    """The delivery target folder already exists; nothing is overwritten."""

    code = "destination_exists"


class DeliveryNotConfiguredError(CurationTransformError):
    """The server lacks the credentials this delivery needs."""

    code = "delivery_not_configured"


class DeliveryRejectedError(CurationTransformError):
    """The delivery target answered with a refusal (an HTTP 4xx such as no
    permission, a request limit or no storage left): what it refused did not
    happen, so the outcome is known."""

    code = "delivery_rejected"


class MergeCompatibilityError(CurationTransformError):
    """The merge sources cannot be combined as requested."""

    code = "merge_incompatible"


class MergeEditsChangedError(CurationTransformError):
    """Task overrides or Flags a merge request bound changed before its job
    started; requesting the merge again binds the current ones."""

    code = "merge_edits_changed"


class RequestRefusedError(CurationTransformError, ValueError):
    """DatasetUI refuses the request for a reason it words itself in Korean
    (which episode, which numbers, what to change): the sentence reaches the
    person as it is, as the 409 of a request or as a failed job's message
    (code "request_refused"). Only sentences DatasetUI writes for people go
    in it, never a library's text."""

    code = "request_refused"
