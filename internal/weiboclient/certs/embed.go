// Package certs contains the WebIM intermediate bundled by both deployments.
package certs

import _ "embed"

//go:embed geotrust-g2-tls-cn-rsa4096-sha256-2022-ca1.pem
var WebIM []byte
