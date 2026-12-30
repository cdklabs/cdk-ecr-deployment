// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetECRRegion(t *testing.T) {
	assert.Equal(t,
		"us-west-2",
		GetECRRegion("docker://1234567890.dkr.ecr.us-west-2.amazonaws.com/test:ubuntu"),
	)
	assert.Equal(t,
		"us-east-1",
		GetECRRegion("docker://1234567890.dkr.ecr.us-east-1.amazonaws.com/test:ubuntu"),
	)
	assert.Equal(t,
		"cn-north-1",
		GetECRRegion("docker://1234567890.dkr.ecr.cn-north-1.amazonaws.com/test:ubuntu"),
	)
}

func TestGetCredsType(t *testing.T) {
	assert.Equal(t, SECRET_ARN, GetCredsType("arn:aws:secretsmanager:us-west-2:00000:secret:fake-secret"))
	assert.Equal(t, SECRET_ARN, GetCredsType("arn:aws-cn:secretsmanager:cn-north-1:00000:secret:fake-secret"))
	assert.Equal(t, SECRET_NAME, GetCredsType("fake-secret"))
	assert.Equal(t, SECRET_TEXT, GetCredsType("username:password"))
	assert.Equal(t, SECRET_NAME, GetCredsType(""))
}

func TestParseJsonSecret(t *testing.T) {
	secretPlainText := "user_val:pass_val"
	isValid := json.Valid([]byte(secretPlainText))
	assert.False(t, isValid)

	secretJson := "{\"username\":\"user_val\",\"password\":\"pass_val\"}"
	isValid = json.Valid([]byte(secretJson))
	assert.True(t, isValid)

	successCase, noError := ParseJsonSecret(secretJson)
	assert.NoError(t, noError)
	assert.Equal(t, secretPlainText, successCase)

	failParseCase, jsonParseError := ParseJsonSecret("{\"user}")
	assert.Equal(t, "", failParseCase)
	assert.Error(t, jsonParseError)
	assert.Contains(t, "error parsing json secret: unexpected end of JSON input", jsonParseError.Error())

	noUsernameCase, usernameError := ParseJsonSecret("{\"password\":\"pass_val\"}")
	assert.Equal(t, "", noUsernameCase)
	assert.Error(t, usernameError)
	assert.Contains(t, "error parsing username from json secret", usernameError.Error())

	noPasswordCase, passwordError := ParseJsonSecret("{\"username\":\"user_val\"}")
	assert.Equal(t, "", noPasswordCase)
	assert.Error(t, passwordError)
	assert.Contains(t, "error parsing password from json secret", passwordError.Error())
}

func TestGetArchChoice(t *testing.T) {
	assert.Equal(t, "amd64", GetArchChoice("amd64", false))
	assert.Equal(t, "", GetArchChoice("amd64", true))
	assert.Equal(t, "arm64", GetArchChoice("arm64", false))
	assert.Equal(t, "", GetArchChoice("arm64", true))
}

func TestGetImageTagsMap(t *testing.T) {
	validJson := `{"amd64":"v1.0-amd64", "arm64":"v1.0-arm64"}`
	tags, err := GetImageTagsMap(validJson)
	assert.NoError(t, err)
	assert.Equal(t, "v1.0-amd64", tags["amd64"])
	assert.Equal(t, "v1.0-arm64", tags["arm64"])

	invalidJson := `{"amd64":"v1.0-amd64"`
	_, err = GetImageTagsMap(invalidJson)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "error parsing arch image tags")
}

func TestGetImageDestination(t *testing.T) {
	dest := "docker://123456789.dkr.ecr.us-west-2.amazonaws.com/my-repo:latest"
	result := GetImageDestination(dest, "v1.0-amd64")
	assert.Equal(t, "docker://123456789.dkr.ecr.us-west-2.amazonaws.com/my-repo:v1.0-amd64", result)

	destNoTag := "docker://123456789.dkr.ecr.us-west-2.amazonaws.com/my-repo"
	result = GetImageDestination(destNoTag, "v1.0-arm64")
	assert.Equal(t, "docker://123456789.dkr.ecr.us-west-2.amazonaws.com/my-repo:v1.0-arm64", result)
}
func TestGetRetryConfigs(t *testing.T) {
	testCases := []struct {
		name                string
		jsonData            string
		expectedNumAttempts int
		expectedBaseDelay   float64
		expectedMaxDelay    float64
		expectErr           bool
	}{
		{
			name:                "successfully parses json",
			jsonData:            `{"numAttempts": 2, "baseDelay": 2, "maxDelay": 20}`,
			expectedNumAttempts: 2,
			expectedBaseDelay:   2.0,
			expectedMaxDelay:    20.0,
			expectErr:           false,
		},
		{
			name:                "successfully parses json with missing numAttempts",
			jsonData:            `{"baseDelay": 2, "maxDelay": 20}`,
			expectedNumAttempts: 1,
			expectedBaseDelay:   2.0,
			expectedMaxDelay:    20.0,
			expectErr:           false,
		},
		{
			name:                "successfully parses json with missing baseDelay",
			jsonData:            `{"numAttempts": 2, "maxDelay": 20}`,
			expectedNumAttempts: 2,
			expectedBaseDelay:   1.0,
			expectedMaxDelay:    20.0,
			expectErr:           false,
		},
		{
			name:                "successfully parses json with missing maxDelay",
			jsonData:            `{"numAttempts": 2, "baseDelay": 1}`,
			expectedNumAttempts: 2,
			expectedBaseDelay:   1.0,
			expectedMaxDelay:    1.0,
			expectErr:           false,
		},
		{
			name:                "successfully parses json with empty json data",
			jsonData:            `{}`,
			expectedNumAttempts: 1,
			expectedBaseDelay:   1.0,
			expectedMaxDelay:    1.0,
			expectErr:           false,
		},
		{
			name:                "successfully parses json with empty string",
			jsonData:            "",
			expectedNumAttempts: 1,
			expectedBaseDelay:   1.0,
			expectedMaxDelay:    1.0,
			expectErr:           false,
		},
		{
			name:      "fails to parses json with unknown field",
			jsonData:  `{"numAttempts": 2, "baseDelay": 2, "maxDelay": 20, "invalid": "invalid"}`,
			expectErr: true,
		},
		{
			name:      "fails to parses json with invalid values",
			jsonData:  `{"numAttempts": "abc", "baseDelay": 2, "maxDelay": 20}`,
			expectErr: true,
		},
		{
			name:      "fails to parse negative value for numAttempts",
			jsonData:  `{"numAttempts": -1, "baseDelay": 2, "maxDelay": 20}`,
			expectErr: true,
		},
		{
			name:      "fails to parse negative value for baseDelay",
			jsonData:  `{"numAttempts": 2, "baseDelay": -1, "maxDelay": 20}`,
			expectErr: true,
		},
		{
			name:      "fails to parse negative value for maxDelay",
			jsonData:  `{"numAttempts": 2, "baseDelay": 2, "maxDelay": -1}`,
			expectErr: true,
		},
		{
			name:      "fails to parse invalid range between baseDelay and maxDelay",
			jsonData:  `{"numAttempts": 2, "baseDelay": 2, "maxDelay": 1}`,
			expectErr: true,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			config, err := GetRetryConfigs(tc.jsonData)

			if tc.expectErr {
				assert.Error(t, err)
			} else {
				require.NoError(t, err)
				assert.Equal(t, tc.expectedNumAttempts, *config.NumAttempts)
				assert.Equal(t, tc.expectedBaseDelay, *config.BaseDelay)
				assert.Equal(t, tc.expectedMaxDelay, *config.MaxDelay)
			}
		})
	}
}

// mockAPIError implements smithy.APIError for testing
type mockAPIError struct {
	code    string
	message string
	fault   int
}

func (e *mockAPIError) Error() string {
	return fmt.Sprintf("%s: %s", e.code, e.message)
}
func (e *mockAPIError) ErrorCode() string {
	return e.code
}
func (e *mockAPIError) ErrorMessage() string {
	return e.message
}
func (e *mockAPIError) ErrorFault() int {
	return e.fault
}

func TestIsRetryableError(t *testing.T) {
	testCases := []struct {
		name     string
		err      error
		expected bool
	}{
		{
			name:     "nil error returns false",
			err:      nil,
			expected: false,
		},
		// ECR API rate limits
		{
			name:     "smithy APIError with ECR rate exceed message",
			err:      &mockAPIError{code: "ThrottlingException", message: "toomanyrequests: Rate exceeded"},
			expected: true,
		},
		{
			name:     "smithy APIError without rate limit message",
			err:      &mockAPIError{code: "ValidationException", message: "invalid parameter"},
			expected: false,
		},
		{
			name:     "error with toomanyrequests",
			err:      errors.New("toomanyrequests: slow down"),
			expected: true,
		},
		{
			name:     "error with ratelimitexceeded",
			err:      errors.New("RateLimitExceeded: try again later"),
			expected: true,
		},
		{
			name:     "error with rate exceeded",
			err:      errors.New("Rate exceeded for API calls"),
			expected: true,
		},
		{
			name:     "error with rate and exceed separately",
			err:      errors.New("the rate has been exceeded"),
			expected: true,
		},
		{
			name:     "wrapped smithy APIError with rate limit message",
			err:      fmt.Errorf("wrapped: %w", &mockAPIError{code: "ThrottlingException", message: "toomanyrequests: Rate exceeded"}),
			expected: true,
		},
		// S3 throttling (read-side)
		{
			name:     "S3 503 Slow Down during blob read",
			err:      errors.New("reading blob sha256:abc123: fetching blob: received unexpected HTTP status: 503 Slow Down (RequestId: req-001)"),
			expected: true,
		},
		{
			name:     "S3 503 Service Unavailable during blob read",
			err:      errors.New("reading blob sha256:def456: fetching blob: received unexpected HTTP status: 503 Service Unavailable (RequestId: req-002)"),
			expected: true,
		},
		// Transient network errors
		{
			name:     "500 Internal Server Error during blob read",
			err:      errors.New("reading blob sha256:ghi789: fetching blob: received unexpected HTTP status: 500 Internal Server Error (RequestId: req-003)"),
			expected: true,
		},
		{
			name:     "connection reset by peer during image init",
			err:      errors.New("initializing source docker://123456789012.dkr.ecr.us-west-2.amazonaws.com/repo:tag: read tcp 10.0.0.1:48000->10.0.0.2:443: read: connection reset by peer"),
			expected: true,
		},
		{
			name:     "connection timed out during image init",
			err:      errors.New("initializing source docker://123456789012.dkr.ecr.us-west-2.amazonaws.com/repo:tag: Get \"https://123456789012.dkr.ecr.us-west-2.amazonaws.com/v2/repo/manifests/tag\": dial tcp 10.0.0.2:443: connect: connection timed out"),
			expected: true,
		},
		{
			name:     "TLS handshake timeout during blob read",
			err:      errors.New("reading blob sha256:abc123: Get \"https://123456789012.dkr.ecr.us-west-2.amazonaws.com/v2/repo/blobs/sha256:abc123\": net/http: TLS handshake timeout"),
			expected: true,
		},
		{
			name:     "use of closed network connection during blob write",
			err:      errors.New("writing blob: Patch \"https://123456789012.dkr.ecr.us-west-2.amazonaws.com/v2/repo/blobs/uploads/uuid\": write tcp 10.0.0.1:48000->10.0.0.2:443: use of closed network connection"),
			expected: true,
		},
		// Negative cases
		{
			name:     "S3 503 Slow Down during blob read",
			err:      errors.New("reading blob sha256:abc123: fetching blob: received unexpected HTTP status: 503 Slow Down (RequestId: req-001)"),
			expected: true,
		},
		{
			name:     "S3 503 Service Unavailable during blob read",
			err:      errors.New("reading blob sha256:def456: fetching blob: received unexpected HTTP status: 503 Service Unavailable (RequestId: req-002)"),
			expected: true,
		},
		{
			name:     "bare slow down string",
			err:      errors.New("Slow Down"),
			expected: true,
		},
		{
			name:     "500 Internal Server Error during blob read",
			err:      errors.New("reading blob sha256:ghi789: fetching blob: received unexpected HTTP status: 500 Internal Server Error (RequestId: req-003)"),
			expected: true,
		},
		{
			name:     "connection reset by peer during image init",
			err:      errors.New("initializing source docker://123456789012.dkr.ecr.us-west-2.amazonaws.com/repo:tag: read tcp 10.0.0.1:48000->10.0.0.2:443: read: connection reset by peer"),
			expected: true,
		},
		{
			name:     "unrelated error returns false",
			err:      errors.New("connection timeout"),
			expected: false,
		},
		{
			name:     "permanent error returns false",
			err:      errors.New("invalid image reference format"),
			expected: false,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			result := IsRetryableError(tc.err)
			assert.Equal(t, tc.expected, result)
		})
	}
}

func TestBackoffWithJitter(t *testing.T) {
	testCases := []struct {
		name      string
		attempt   int
		baseDelay float64
		maxDelay  float64
		expectMin time.Duration
		expectMax time.Duration
	}{
		{
			name:      "attempt 0 always returns [0, baseDelay]",
			attempt:   0,
			baseDelay: 1.0,
			maxDelay:  10.0,
			expectMin: time.Duration(0.0 * float64(time.Second)),
			expectMax: time.Duration(1.0 * float64(time.Second)),
		},
		{
			name:      "attempt 1 range is [0, baseDelay*2]",
			attempt:   1,
			baseDelay: 1.0,
			maxDelay:  10.0,
			expectMin: time.Duration(0.0 * float64(time.Second)),
			expectMax: time.Duration(2.0 * float64(time.Second)),
		},
		{
			name:      "attempt 3 range is [0, baseDelay*8]",
			attempt:   3,
			baseDelay: 1.0,
			maxDelay:  30.0,
			expectMin: time.Duration(0.0 * float64(time.Second)),
			expectMax: time.Duration(8.0 * float64(time.Second)),
		},
		{
			name:      "delay is capped at [0, maxDelay]",
			attempt:   10,
			baseDelay: 1.0,
			maxDelay:  5.0,
			expectMin: time.Duration(0.0 * float64(time.Second)),
			expectMax: time.Duration(5.0 * float64(time.Second)),
		},
		{
			name:      "baseDelay equals maxDelay returns fixed delay",
			attempt:   5,
			baseDelay: 2.0,
			maxDelay:  2.0,
			expectMin: time.Duration(2.0 * float64(time.Second)),
			expectMax: time.Duration(2.0 * float64(time.Second)),
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			// Run multiple iterations to exercise the random range
			for i := 0; i < 100; i++ {
				result := BackoffWithJitter(tc.attempt, tc.baseDelay, tc.maxDelay)
				assert.GreaterOrEqual(t, result, tc.expectMin,
					"attempt %d iteration %d: got %v, want >= %v", tc.attempt, i, result, tc.expectMin)
				assert.LessOrEqual(t, result, tc.expectMax,
					"attempt %d iteration %d: got %v, want <= %v", tc.attempt, i, result, tc.expectMin)
			}
		})
	}
}

func TestNewImageOptsPrivateECR(t *testing.T) {
	tests := []struct {
		name       string
		uri        string
		wantLogin  bool
		wantPublic bool
		wantRegion string
	}{
		{"us-west-2", "docker://123456789.dkr.ecr.us-west-2.amazonaws.com/repo:tag", true, false, "us-west-2"},
		{"us-east-1", "docker://123456789.dkr.ecr.us-east-1.amazonaws.com/repo:tag", true, false, "us-east-1"},
		{"cn-north-1", "docker://123456789.dkr.ecr.cn-north-1.amazonaws.com.cn/repo:tag", true, false, "cn-north-1"},
		{"fips", "docker://123456789.dkr.ecr-fips.us-gov-west-1.amazonaws.com/repo:tag", true, false, "us-gov-west-1"},
		{"dual-stack", "docker://123456789.dkr-ecr.eu-west-1.on.aws/repo:tag", true, false, "eu-west-1"},
		{"dual-stack fips", "docker://123456789.dkr-ecr-fips.us-west-2.on.aws/repo:tag", true, false, "us-west-2"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			opts := NewImageOpts(tt.uri, "amd64", false)
			assert.True(t, opts.requireECRLogin)
			assert.False(t, opts.requireECRPublicLogin)
			assert.Equal(t, tt.wantRegion, opts.region)
		})
	}
}

func TestNewImageOptsPublicECR(t *testing.T) {
	tests := []struct {
		name string
		uri  string
	}{
		{"nginx", "docker://public.ecr.aws/nginx/nginx:latest"},
		{"custom alias", "docker://public.ecr.aws/myalias/myrepo:v1.0"},
		{"no tag", "docker://public.ecr.aws/myalias/myrepo"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			opts := NewImageOpts(tt.uri, "amd64", false)
			assert.False(t, opts.requireECRLogin)
			assert.True(t, opts.requireECRPublicLogin)
			assert.Equal(t, "us-east-1", opts.region)
		})
	}
}

func TestNewImageOptsExternalRegistry(t *testing.T) {
	tests := []struct {
		name string
		uri  string
	}{
		{"dockerhub", "docker://docker.io/library/nginx:latest"},
		{"ghcr", "docker://ghcr.io/owner/repo:latest"},
		{"quay", "docker://quay.io/org/repo:v1.0"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			opts := NewImageOpts(tt.uri, "amd64", false)
			assert.False(t, opts.requireECRLogin)
			assert.False(t, opts.requireECRPublicLogin)
			assert.Equal(t, "", opts.region)
		})
	}
}

func TestNewECRAuth(t *testing.T) {
	expiry := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	auth, err := newECRAuth(base64.StdEncoding.EncodeToString([]byte("AWS:longtoken")), expiry)
	assert.NoError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString([]byte("AWS:longtoken")), auth.Token)
	assert.Equal(t, "AWS", auth.User)
	assert.Equal(t, "longtoken", auth.Pass)
	assert.Equal(t, expiry, auth.ExpiresAt)

	auth, err = newECRAuth(base64.StdEncoding.EncodeToString([]byte("user:pass:with:colons")), expiry)
	assert.NoError(t, err)
	assert.Equal(t, "user", auth.User)
	assert.Equal(t, "pass:with:colons", auth.Pass)

	_, err = newECRAuth("not-valid-base64!!!", expiry)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "error decoding auth token")

	_, err = newECRAuth(base64.StdEncoding.EncodeToString([]byte("nocolon")), expiry)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "invalid auth token format")
}
