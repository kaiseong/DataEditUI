from __future__ import annotations


class KeepModelError(ValueError):
    """A keep-model request or job cannot go on; the message is for the user."""
