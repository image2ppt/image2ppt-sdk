"""Official Python client for the image2ppt API.

Convert images and PDFs into editable PowerPoint (.pptx) decks.

    from image2ppt import Image2PPTClient

    client = Image2PPTClient(api_key="i2p_live_...")
    job = client.convert(["slide1.png", "report.pdf"], dest_path="out.pptx")
    print("credits used:", job.credits_used)

See https://github.com/image2ppt/image2ppt-sdk for docs and examples.
"""

from __future__ import annotations

from ._limits import (
    BATCH_TARGET_BYTES,
    MAX_FILE_BYTES,
    MAX_IMAGE_FILE_BYTES,
    MAX_PAGES_PER_JOB,
    MAX_PDF_FILE_BYTES,
    MAX_UPLOAD_BYTES,
    UploadItem,
    check_file_size,
    check_page_selection,
    check_submission,
    plan_batches,
)
from .client import DEFAULT_BASE_URL, Image2PPTClient, ProgressCallback
from .errors import (
    APIConnectionError,
    APITimeoutError,
    AuthenticationError,
    IdempotencyKeyInProgressError,
    IdempotencyKeyMismatchError,
    Image2PPTError,
    Image2PPTTimeoutError,
    InsufficientCreditsError,
    InvalidAspectRatioError,
    InvalidCallbackUrlError,
    InvalidFileError,
    InvalidIdempotencyKeyError,
    InvalidNameError,
    InvalidPagesError,
    InvalidParameterError,
    InvalidUrlError,
    JobAlreadyFinishedError,
    JobCancelledError,
    JobFailedError,
    JobNotFoundError,
    MalformedResponseError,
    MalformedUploadError,
    NoFilesError,
    NotReadyError,
    OutputExpiredError,
    PageRateExceededError,
    PagesOutOfRangeError,
    RateLimitedError,
    ServerError,
    TooManySlidesError,
    UploadAbortedError,
    UrlFetchFailedError,
    WebhookVerificationError,
)
from .models import (
    CallbackStatus,
    CancellationResult,
    Job,
    JobList,
    PageError,
    PageProgress,
    PageResult,
)
from ._webhook import WebhookEvent, verify_webhook
from ._version import __version__

__all__ = [
    "Image2PPTClient",
    "ProgressCallback",
    "Job",
    "PageResult",
    "PageProgress",
    "PageError",
    "CancellationResult",
    "CallbackStatus",
    "JobList",
    "WebhookEvent",
    "verify_webhook",
    "DEFAULT_BASE_URL",
    "MAX_FILE_BYTES",
    "MAX_IMAGE_FILE_BYTES",
    "MAX_PDF_FILE_BYTES",
    "MAX_UPLOAD_BYTES",
    "BATCH_TARGET_BYTES",
    "MAX_PAGES_PER_JOB",
    "UploadItem",
    "check_file_size",
    "check_submission",
    "check_page_selection",
    "plan_batches",
    "Image2PPTError",
    "APIConnectionError",
    "APITimeoutError",
    "MalformedResponseError",
    "ServerError",
    "AuthenticationError",
    "InvalidFileError",
    "UploadAbortedError",
    "MalformedUploadError",
    "NoFilesError",
    "InvalidAspectRatioError",
    "PageRateExceededError",
    "TooManySlidesError",
    "InsufficientCreditsError",
    "RateLimitedError",
    "IdempotencyKeyInProgressError",
    "IdempotencyKeyMismatchError",
    "InvalidIdempotencyKeyError",
    "InvalidCallbackUrlError",
    "InvalidPagesError",
    "InvalidNameError",
    "PagesOutOfRangeError",
    "InvalidParameterError",
    "InvalidUrlError",
    "UrlFetchFailedError",
    "WebhookVerificationError",
    "JobNotFoundError",
    "JobAlreadyFinishedError",
    "JobCancelledError",
    "NotReadyError",
    "OutputExpiredError",
    "JobFailedError",
    "Image2PPTTimeoutError",
    "__version__",
]
