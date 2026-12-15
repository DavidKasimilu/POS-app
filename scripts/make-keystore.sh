#!/usr/bin/env bash
# Creates YOUR OWN private signing key (do this once, keep the file + passwords safe).
# Then add the 4 GitHub secrets printed at the end. Never commit the .jks file.
set -e
read -rp "Key alias [qspos]: " ALIAS; ALIAS=${ALIAS:-qspos}
read -rsp "Choose a password (min 6 chars): " PASS; echo
keytool -genkeypair -v -keystore release.jks -storetype PKCS12 -alias "$ALIAS" \
  -keyalg RSA -keysize 2048 -validity 10950 -storepass "$PASS" -keypass "$PASS" \
  -dname "CN=QuickSell POS, O=QuickSell, C=KE"
echo
echo "Add these in GitHub -> Settings -> Secrets and variables -> Actions:"
echo "  ANDROID_KEYSTORE_BASE64   = $(base64 -w0 release.jks 2>/dev/null || base64 release.jks | tr -d '\n')"
echo "  ANDROID_KEYSTORE_PASSWORD = (the password you typed)"
echo "  ANDROID_KEY_ALIAS         = $ALIAS"
echo "  ANDROID_KEY_PASSWORD      = (same password)"
echo "Back up release.jks somewhere safe. Lose it and users must uninstall to update."
