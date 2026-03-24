"""
SkyPack upload Lambda — receives a processed .spack file from the browser
and stores it in S3 for CloudFront CDN caching.

Environment variables:
  BUCKET_NAME    — S3 bucket name (e.g. "astro-spectrum-cache")
  UPLOAD_TOKEN   — shared secret checked in X-Upload-Token header
  ALLOWED_ORIGIN — CORS origin to allow (e.g. "https://xxx.amplifyapp.com")

Trigger: Lambda Function URL (HTTP API), POST /
Query string: ?key=sky/ra083.50_dec-05.50_fov0.50.spack
Body: raw .spack bytes (application/octet-stream)
"""

import base64
import json
import os
import re

import boto3

s3 = boto3.client('s3')

BUCKET  = os.environ['BUCKET_NAME']
TOKEN   = os.environ.get('UPLOAD_TOKEN', '')
ORIGIN  = os.environ.get('ALLOWED_ORIGIN', '*')
MAGIC   = b'SPACK001'
MAX_SIZE = 3 * 1024 * 1024   # 3 MB hard limit
KEY_RE  = re.compile(r'^sky/ra-?\d+\.\d+_dec-?\d+\.\d+_fov\d+\.\d+\.spack$')

CORS_HEADERS = {
    'Access-Control-Allow-Origin': ORIGIN,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Upload-Token',
}


def respond(status, body, extra_headers=None):
    headers = {**CORS_HEADERS, 'Content-Type': 'application/json'}
    if extra_headers:
        headers.update(extra_headers)
    return {'statusCode': status, 'headers': headers, 'body': json.dumps(body)}


def handler(event, context):
    # Handle CORS preflight
    if event.get('requestContext', {}).get('http', {}).get('method') == 'OPTIONS':
        return respond(200, 'ok')

    # Validate upload token
    headers = {k.lower(): v for k, v in (event.get('headers') or {}).items()}
    if TOKEN and headers.get('x-upload-token') != TOKEN:
        return respond(401, {'error': 'Unauthorized'})

    # Validate cache key
    qs  = event.get('queryStringParameters') or {}
    key = qs.get('key', '')
    if not KEY_RE.match(key):
        return respond(400, {'error': f'Invalid key: {key!r}'})

    # Decode body
    raw = event.get('body') or ''
    if event.get('isBase64Encoded'):
        body = base64.b64decode(raw)
    else:
        body = raw.encode() if isinstance(raw, str) else raw

    # Validate magic bytes and size
    if not body[:8] == MAGIC:
        return respond(400, {'error': 'Not a SkyPack file'})
    if len(body) > MAX_SIZE:
        return respond(413, {'error': f'Too large: {len(body)} bytes'})

    # Skip if already cached (idempotent)
    try:
        s3.head_object(Bucket=BUCKET, Key=key)
        return respond(200, {'ok': True, 'cached': True})
    except s3.exceptions.ClientError:
        pass   # not found → proceed to write

    # Write to S3
    s3.put_object(
        Bucket=BUCKET,
        Key=key,
        Body=body,
        ContentType='application/octet-stream',
        CacheControl='public, max-age=31536000, immutable',
    )

    return respond(201, {'ok': True, 'key': key, 'bytes': len(body)})
