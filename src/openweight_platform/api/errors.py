"""Stable service errors mapped to safe public HTTP responses."""

from __future__ import annotations


class ServiceError(Exception):
    status_code = 500
    code = "internal_error"
    public_message = "The service could not complete the request."


class InvalidRequestError(ServiceError):
    status_code = 400
    code = "invalid_request"
    public_message = "The request is not valid for the requested operation."


class AuthenticationRequiredError(ServiceError):
    status_code = 401
    code = "authentication_required"
    public_message = "Valid bearer authentication is required."


class PermissionDeniedError(ServiceError):
    status_code = 403
    code = "permission_denied"
    public_message = "The authenticated identity is not authorized for this operation."


class ResourceNotFoundError(ServiceError):
    status_code = 404
    code = "not_found"
    public_message = "The requested resource was not found."


class StateConflictError(ServiceError):
    status_code = 409
    code = "state_conflict"
    public_message = "The request conflicts with the current resource state."


class PublicDemoBusyError(ServiceError):
    status_code = 429
    code = "public_demo_busy"
    public_message = (
        "The public demo is receiving several requests. Please try again shortly."
    )


class DependencyUnavailableError(ServiceError):
    status_code = 503
    code = "dependency_unavailable"
    public_message = "A required service dependency is unavailable."


class UnsafeResultError(ServiceError):
    status_code = 500
    code = "unsafe_internal_result"
    public_message = "The service produced a result that cannot be exposed."


class AudioTooLargeError(ServiceError):
    status_code = 413
    code = "audio_too_large"
    public_message = "The recording is too large."


class UnsupportedAudioError(ServiceError):
    status_code = 415
    code = "unsupported_audio"
    public_message = "The recording format is not supported."


class InvalidAudioInputError(ServiceError):
    status_code = 422
    code = "invalid_audio"
    public_message = "The recording is empty, too long, or could not be read."


class NoSpeechDetectedError(ServiceError):
    status_code = 422
    code = "no_speech"
    public_message = "No speech was heard in the recording."


class VoiceDependencyError(ServiceError):
    status_code = 503
    code = "voice_unavailable"
    public_message = "Local speech processing is unavailable."


class VoiceTimeoutError(ServiceError):
    status_code = 504
    code = "voice_timeout"
    public_message = "Speech synthesis took too long."


__all__ = [
    "AudioTooLargeError",
    "AuthenticationRequiredError",
    "DependencyUnavailableError",
    "InvalidAudioInputError",
    "InvalidRequestError",
    "NoSpeechDetectedError",
    "PermissionDeniedError",
    "PublicDemoBusyError",
    "ResourceNotFoundError",
    "ServiceError",
    "StateConflictError",
    "UnsafeResultError",
    "UnsupportedAudioError",
    "VoiceDependencyError",
    "VoiceTimeoutError",
]
