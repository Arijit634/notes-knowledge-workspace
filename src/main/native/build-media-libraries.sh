#!/bin/sh
# Controlled security updates of two existing runtime libraries, not new services.
set -eu
test "$(id -u)" = 0
test ! -e /media-library-build
mkdir /media-library-build /media-library-packages
cd /media-library-build
architecture="$(dpkg --print-architecture)"
triplet="$(gcc -dumpmachine)"
case "$architecture:$triplet" in amd64:x86_64-linux-gnu|arm64:aarch64-linux-gnu) ;; *) exit 1 ;; esac

curl --fail --location --retry 0 --max-time 90 --max-filesize 20000000 --proto '=https' --tlsv1.2 \
  https://downloads.sourceforge.net/project/freetype/freetype2/2.15.0/freetype-2.15.0.tar.xz -o freetype-2.15.0.tar.xz
printf '%s  %s\n' 93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5 freetype-2.15.0.tar.xz | sha256sum --check --strict -
curl --fail --location --retry 0 --max-time 90 --max-filesize 20000000 --proto '=https' --tlsv1.2 \
  https://github.com/libexpat/libexpat/releases/download/R_2_10_0/expat-2.10.0.tar.xz -o expat-2.10.0.tar.xz
printf '%s  %s\n' c624ba2998fc65df1163a49641ff3f9ab73138b11641d92c86bee0fb01b1bc7f expat-2.10.0.tar.xz | sha256sum --check --strict -
# Pin the merged unknown-encoding overread fix and its regression, then the
# separately reviewed maintainer proposals for attribute deduplication (PR1537)
# and complete entropy reads (PR1542).
# No branch head is fetched during the build.
# These exact reviewed patch bytes are retained with the source: GitHub's
# generated .patch index abbreviations can change without changing the commit.
# Upstream origin: https://github.com/libexpat/libexpat/commit/<commit>.patch
for pin in \
  bf26290d2f021111cf806753dcb87d165f53571b:56b71deecec296aba42cd80ebde30215527aec9fa5c3ea183d0a056f2bb1520e \
  3d77567612994172f9d09b46f31bb604e16fb08d:42caed50fae3f88186155b0c4280025a89913a83aed2a02986b545e0a8d1e7ed \
  05075975dc246f5f6c0757d532f22f518850e7af:89d6e66a1c346ffcb57abfaf5fc6b251b351d6dcc778270e09ea513ab9e4eb89 \
  accaab524822d6191bc2ddbeeb7f01e0a56c37fc:1fdb79a47cb5e5c57b5f39f4e462541d2fb5784bf6d4fcdc0496bcbb28e6a2a0 \
  307189a1aca41873aed81df4640a8f60874fc5e2:9db33d71c4e09e238ee96e94ce37d6037c6a4a5a4184963ae8db21847b107b27 \
  37ab297fd1a32f6e22192ab881b24cb46b9abf82:0d72801b3425e21df43ed248a48457844b1af4bf19aac9480104346aa996d179; do
  commit=${pin%%:*}; digest=${pin#*:}
  cp "/native/upstream/expat-$commit.patch" "expat-$commit.patch"
  printf '%s  %s\n' "$digest" "expat-$commit.patch" | sha256sum --check --strict -
done

# The old distribution packages supply the same existing runtime dependency set.
# Local .deb ownership/version metadata accurately identifies replaced files;
# the old vulnerable shared-library files are removed by dpkg's normal upgrade.
freetype_dependencies="$(dpkg-query -W -f='${Depends}' libfreetype6)"
expat_dependencies="$(dpkg-query -W -f='${Depends}' libexpat1)"
case "$freetype_dependencies" in *libbz2-1.0*) ;; *) freetype_dependencies="$freetype_dependencies, libbz2-1.0" ;; esac
tar -xJf freetype-2.15.0.tar.xz
tar -xJf expat-2.10.0.tar.xz
for commit in bf26290d2f021111cf806753dcb87d165f53571b 3d77567612994172f9d09b46f31bb604e16fb08d 05075975dc246f5f6c0757d532f22f518850e7af; do
  (cd expat-2.10.0 && patch --batch --fuzz=0 -p2 < "../expat-$commit.patch")
done
# Only the upstream test's allocation API needs adapting to the stable release.
# Keep the source-overread assertion, attack bytes and error expectation intact.
(cd expat-2.10.0 && patch --batch --fuzz=0 -p1 < /native/expat-2.10-regression-compat.patch)
cp /native/expat-2.10-regression-compat.patch /media-library-build/
(cd freetype-2.15.0 && ./configure --prefix=/usr --libdir="/usr/lib/$triplet" \
  --enable-shared --disable-static --with-harfbuzz=no --with-zlib=yes --with-bzip2=yes --with-png=yes --with-brotli=yes \
  && make -j2 && make DESTDIR=/media-library-build/freetype-stage install)
(cd expat-2.10.0 && ./configure --prefix=/usr --libdir="/usr/lib/$triplet" \
  --enable-shared --disable-static --without-docbook --without-examples --without-xmlwf \
  && make -j2)
# Reproduce CVE-2026-137992 before the maintainer-proposed fix, then require
# bounded allocation and first-declaration semantics with that exact patch.
gcc -std=c11 -O2 -Wall -Wextra -Werror -Iexpat-2.10.0/lib \
  /native/expat-attribute-regression.c -Lexpat-2.10.0/lib/.libs -lexpat \
  -o /media-library-build/expat-attribute-regression
LD_LIBRARY_PATH=/media-library-build/expat-2.10.0/lib/.libs \
  /media-library-build/expat-attribute-regression --negative > /media-library-build/expat-attribute-negative.json
# Reproduce the short-read failure in the real entropy function before applying
# the separately pinned maintainer proposal; no random device is used by the test.
gcc -std=c11 -O2 -Wall -Wextra -Werror -Iexpat-2.10.0/lib \
  /native/expat-entropy-regression.c -o /media-library-build/expat-entropy-regression
/media-library-build/expat-entropy-regression --negative > /media-library-build/expat-entropy-negative.json
for commit in 307189a1aca41873aed81df4640a8f60874fc5e2 37ab297fd1a32f6e22192ab881b24cb46b9abf82; do
  (cd expat-2.10.0 && patch --batch --fuzz=0 -p2 < "../expat-$commit.patch")
done
gcc -std=c11 -O2 -Wall -Wextra -Werror -Iexpat-2.10.0/lib \
  /native/expat-entropy-regression.c -o /media-library-build/expat-entropy-regression
/media-library-build/expat-entropy-regression > /media-library-build/expat-entropy-regression.json
(cd expat-2.10.0 && patch --batch --fuzz=0 -p2 < ../expat-accaab524822d6191bc2ddbeeb7f01e0a56c37fc.patch \
  && make -j2 && make check && make DESTDIR=/media-library-build/expat-stage install)
LD_LIBRARY_PATH=/media-library-build/expat-2.10.0/lib/.libs \
  /media-library-build/expat-attribute-regression > /media-library-build/expat-attribute-regression.json

package_library() {
  package="$1"; source_name="$2"; version="$3"; stage="$4"; stem="$5"; dependencies="$6"; revision="$7"
  directory="/media-library-build/$package-package"
  mkdir -p "$directory/DEBIAN" "$directory/usr/lib/$triplet" "$directory/usr/share/doc/$package"
  cp -a "$stage/usr/lib/$triplet/$stem".so.* "$directory/usr/lib/$triplet/"
  printf 'Package: %s\nSource: %s\nVersion: %s-0nkw%s\nArchitecture: %s\nMaintainer: NKW Build <build@example.test>\nDepends: %s\nDescription: Controlled upstream security update of the existing media library\n' \
    "$package" "$source_name" "$version" "$revision" "$architecture" "$dependencies" > "$directory/DEBIAN/control"
  if [ "$package" = libfreetype6 ]; then
    cp freetype-2.15.0/docs/FTL.TXT freetype-2.15.0/docs/GPLv2.TXT "$directory/usr/share/doc/$package/"
  else
    cp expat-2.10.0/COPYING "$directory/usr/share/doc/$package/"
  fi
  dpkg-deb --root-owner-group --build "$directory" "/media-library-packages/$package.deb"
}
package_library libfreetype6 freetype 2.15.0 /media-library-build/freetype-stage libfreetype "$freetype_dependencies" 1
package_library libexpat1 expat 2.10.0 /media-library-build/expat-stage libexpat "$expat_dependencies" 4
dpkg -i /media-library-packages/libexpat1.deb /media-library-packages/libfreetype6.deb
ldconfig
mkdir -p /native-diagnostics
cat > /media-library-build/versions.c <<'C'
#include <stdio.h>
#include <string.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include <expat.h>
int main(void) {
    FT_Library library; FT_Int major,minor,patch;
    if (FT_Init_FreeType(&library)) return 1;
    FT_Library_Version(library,&major,&minor,&patch);
    FT_Done_FreeType(library);
    if (major!=2 || minor!=15 || patch!=0 || strcmp(XML_ExpatVersion(),"expat_2.10.0")) return 1;
    /* CVE-2026-134703 requires XML_UNICODE's UTF-16 output conversion.
     * Inspect the loaded library, not only this probe's compile-time headers. */
    const XML_Feature *features=XML_GetFeatureList();
    if (!features || sizeof(XML_Char)!=1) return 1;
    int char_size_verified=0;
    for (; features->feature!=XML_FEATURE_END; ++features) {
        if (features->feature==XML_FEATURE_UNICODE || features->feature==XML_FEATURE_UNICODE_WCHAR_T) return 1;
        if (features->feature==XML_FEATURE_SIZEOF_XML_CHAR) {
            if (features->value!=1) return 1;
            char_size_verified=1;
        }
    }
    if (!char_size_verified) return 1;
    XML_Parser parser=XML_ParserCreate(NULL);
    if (!parser) return 1;
    int ok=XML_Parse(parser,"<nkw/>",6,1)==XML_STATUS_OK;
    XML_ParserFree(parser);
    if (!ok) return 1;
    puts("{\"mediaLibraryVersions\":true,\"freetype\":\"2.15.0\",\"expat\":\"2.10.0\",\"expatXmlCharBytes\":1,\"expatUnicodeOutput\":false,\"abiProbePassed\":true}");
    return 0;
}
C
gcc -std=c11 -O2 -Wall -Wextra -Werror \
  -I/media-library-build/freetype-stage/usr/include/freetype2 -I/media-library-build/expat-stage/usr/include \
  /media-library-build/versions.c "/usr/lib/$triplet/libfreetype.so.6" "/usr/lib/$triplet/libexpat.so.1" \
  -o /native-diagnostics/media-library-versions
mkdir -p /provenance/media-libraries
cp /media-library-build/expat-attribute-*.json /native/expat-attribute-regression.c /provenance/media-libraries/
cp /media-library-build/expat-entropy-*.json /native/expat-entropy-regression.c /provenance/media-libraries/
/native-diagnostics/media-library-versions > /provenance/media-libraries/abi-probe.json
cp freetype-2.15.0.tar.xz expat-2.10.0.tar.xz /provenance/media-libraries/
cp expat-*.patch /provenance/media-libraries/
sha256sum /media-library-packages/*.deb /provenance/media-libraries/*.tar.xz /provenance/media-libraries/*.patch /provenance/media-libraries/*.c /provenance/media-libraries/*.json > /provenance/media-libraries/build-inputs.sha256
dpkg-query -W libfreetype6 libexpat1 > /provenance/media-libraries/package-versions.txt
