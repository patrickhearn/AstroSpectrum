# SkyPack Cache — AWS Deployment

## Architecture

```
Browser
  ├── GET  https://[CF_DOMAIN]/sky/ra083.50_dec-05.50_fov0.50.spack  ← CloudFront → S3
  └── POST https://[LAMBDA_URL]/?key=sky/...                          ← Lambda → S3
```

## 1. Create S3 Bucket

```bash
aws s3api create-bucket \
  --bucket astro-spectrum-cache \
  --region us-east-1

# Block all public access (CloudFront OAI will provide read access)
aws s3api put-public-access-block \
  --bucket astro-spectrum-cache \
  --public-access-block-configuration "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
```

## 2. Create Lambda Function

```bash
# Zip the handler
zip upload_handler.zip upload_handler.py

# Create function
aws lambda create-function \
  --function-name skypack-upload \
  --runtime python3.12 \
  --handler upload_handler.handler \
  --role arn:aws:iam::ACCOUNT_ID:role/lambda-s3-write-role \
  --zip-file fileb://upload_handler.zip \
  --environment Variables="{
    BUCKET_NAME=astro-spectrum-cache,
    UPLOAD_TOKEN=CHOOSE_A_SECRET,
    ALLOWED_ORIGIN=https://YOUR_AMPLIFY_DOMAIN.amplifyapp.com
  }" \
  --timeout 15 \
  --memory-size 256

# Enable Function URL with CORS
aws lambda create-function-url-config \
  --function-name skypack-upload \
  --auth-type NONE \
  --cors '{
    "AllowOrigins": ["https://YOUR_AMPLIFY_DOMAIN.amplifyapp.com"],
    "AllowMethods": ["POST", "OPTIONS"],
    "AllowHeaders": ["Content-Type", "X-Upload-Token"],
    "MaxAge": 86400
  }'

# Allow public invocation via Function URL
aws lambda add-permission \
  --function-name skypack-upload \
  --statement-id FunctionURLAllowPublicAccess \
  --action lambda:InvokeFunctionUrl \
  --principal "*" \
  --function-url-auth-type NONE
```

## 3. IAM Role for Lambda

The Lambda execution role needs `s3:PutObject`, `s3:GetObject`, `s3:HeadObject` on the bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["s3:PutObject", "s3:GetObject", "s3:HeadObject"],
    "Resource": "arn:aws:s3:::astro-spectrum-cache/*"
  }]
}
```

## 4. CloudFront Distribution

Create a distribution with:
- **Origin**: `astro-spectrum-cache.s3.us-east-1.amazonaws.com`
- **Origin access**: Origin Access Control (OAC) — not OAI
- **Cache policy**: Managed-CachingOptimized (or custom: max-age=31536000)
- **Price class**: Use All Edge Locations
- **Default root object**: (leave blank)

After creating, add the bucket policy to allow CloudFront OAC:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {
      "Service": "cloudfront.amazonaws.com"
    },
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::astro-spectrum-cache/*",
    "Condition": {
      "StringEquals": {
        "AWS:SourceArn": "arn:aws:cloudfront::ACCOUNT_ID:distribution/DISTRIBUTION_ID"
      }
    }
  }]
}
```

## 5. Amplify Environment Variables

In the Amplify Console → App → Environment Variables, add:

| Variable | Value |
|----------|-------|
| `VITE_CACHE_CDN` | `https://[CF_DOMAIN].cloudfront.net` |
| `VITE_CACHE_UPLOAD` | `https://[LAMBDA_FUNCTION_URL]` |
| `VITE_UPLOAD_TOKEN` | `CHOOSE_A_SECRET` (same as Lambda env) |

Redeploy the Amplify app after setting these.

## Verification

1. Navigate to a sky position → Network tab shows 9 FITS requests → `.spack` uploaded to S3 in background
2. Navigate to same position again → 1 CloudFront `.spack` request (~300–600 KB) instead of 9 FITS
3. `X-Cache: Hit from cloudfront` header on second request
