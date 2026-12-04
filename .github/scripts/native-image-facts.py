#!/usr/bin/env python3
"""Read-only artifact facts for review. No risk acceptance or release verdict."""
import argparse,hashlib,importlib.util,json,os,pathlib,platform,re,subprocess,tempfile,uuid,zipfile

ROOT=pathlib.Path(__file__).resolve().parents[2]
EXPAT_SECURITY_PATCHES={
    'bf26290d2f021111cf806753dcb87d165f53571b':'56b71deecec296aba42cd80ebde30215527aec9fa5c3ea183d0a056f2bb1520e',
    '3d77567612994172f9d09b46f31bb604e16fb08d':'42caed50fae3f88186155b0c4280025a89913a83aed2a02986b545e0a8d1e7ed',
    '05075975dc246f5f6c0757d532f22f518850e7af':'89d6e66a1c346ffcb57abfaf5fc6b251b351d6dcc778270e09ea513ab9e4eb89',
    'accaab524822d6191bc2ddbeeb7f01e0a56c37fc':'1fdb79a47cb5e5c57b5f39f4e462541d2fb5784bf6d4fcdc0496bcbb28e6a2a0',
    '307189a1aca41873aed81df4640a8f60874fc5e2':'9db33d71c4e09e238ee96e94ce37d6037c6a4a5a4184963ae8db21847b107b27',
    '37ab297fd1a32f6e22192ab881b24cb46b9abf82':'0d72801b3425e21df43ed248a48457844b1af4bf19aac9480104346aa996d179'}
FFMPEG_SECURITY_PATCHES={
    '969c7eb091989a664cb7bf66a1f02051cc46cb52':'594a0cbca9527bc1edab7f76679af5a73cee23aadc878e2cc6a9001e22742c45',
    'd1434518fbd03789e3e5dc0657a7a9f1123ce074':'1fd3c8a2b37bb24fe4c8500422090453e18a06634e2647d8fb50216beb5332b8',
    '71403a21b02a92b925e26e609e9bd3e48df451cf':'af4bf01465777b2b8d159e8cd8a2185f155a0db39baa7fc2c0e6acf4d5f734b8'}

def require(condition,code):
    if not condition:raise ValueError(code)

def validate_expat_attribute_regression(negative,regression,source_hash):
    require(negative==dict(unpatchedDuplicateAttributeGrowthObserved=True,duplicates=8192,cases=2),
        'expat_attribute_negative_control_missing')
    require(regression==dict(expatDuplicateAttributeRegression=True,duplicates=8192,cases=3,
        allocationCeilingBytes=65536,firstDeclarationPreserved=True),'expat_attribute_regression_missing')
    require(source_hash==hashlib.sha256((ROOT/'src/main/native/expat-attribute-regression.c').read_bytes()).hexdigest(),
        'expat_attribute_probe_source_mismatch')
    return dict(negativeControl=negative,regression=regression,sourceSha256=source_hash)

def validate_expat_entropy_regression(negative,regression,source_hash):
    require(negative==dict(unpatchedShortReadFailureObserved=True,bytes=16,bytesRead=3,readCalls=1),
        'expat_entropy_negative_control_missing')
    require(regression==dict(expatEntropyShortReadRegression=True,cases=6,bytes=16,
        shortReadsCompleted=True,interruptionsRetried=True,eofAndErrorsFailClosed=True,
        descriptorAlwaysClosed=True),'expat_entropy_regression_missing')
    require(source_hash==hashlib.sha256((ROOT/'src/main/native/expat-entropy-regression.c').read_bytes()).hexdigest(),
        'expat_entropy_probe_source_mismatch')
    return dict(negativeControl=negative,regression=regression,sourceSha256=source_hash)

def validate_nginx_configuration(edge,source,custody):
    require(edge==source.rstrip(b'\n'),'nginx_configuration_source_mismatch')
    require(custody=='0:0:644','nginx_configuration_custody_mismatch')
    # Source equality prevents an unreviewed include or dynamically rendered
    # feature from being treated as the fixed, restricted HTTP proxy.
    directives=re.sub(r'(?m)#.*$','',edge.decode('utf-8'))
    require(not re.search(r'(?:^|[;{}])\s*(?:stream|mail|ssl_preread|alias|try_files|include|load_module)\b',
        directives),'unreviewed_nginx_routing_directive')
    # TLS belongs to the managed edge. In particular, the TLS 1.3 early-data
    # retry path must remain unavailable, even if a future source edit matches
    # the packaged configuration exactly.
    require(not re.search(r'(?:^|[;{}])\s*ssl_\w+\b|(?:^|[;{}])\s*listen\b[^;{}]*\b(?:ssl|quic)\b',
        directives),'nginx_tls_must_remain_at_managed_edge')
    return dict(nginxConfigurationMatchesSource=True,nginxConfigurationRootOwned=True,
        nginxConfigurationSha256=hashlib.sha256(edge).hexdigest(),nginxRestrictedRouting=True,
        nginxHttpOnly=True)

def validate_ffmpeg_security(patches,negative,regression,upstream,config):
    require(patches==FFMPEG_SECURITY_PATCHES,'ffmpeg_security_patch_identity_mismatch')
    require(negative==dict(unpatchedCleanupExit=139,expectedStackExhaustion=True,coreDumpEnabled=False),
        'ffmpeg_negative_control_missing')
    require(regression==dict(ffmpegEncryptionRegression=True,cleanupNodes=100000,
        appendRecords=10000,boundedStackKiB=256),'ffmpeg_security_regression_missing')
    require(upstream==dict(upstreamEncryptionInfoFatePassed=True),'ffmpeg_upstream_tests_missing')
    require('!CONFIG_CDXL_DECODER=yes' in config.splitlines(),'unexpected_cdxl_decoder')
    return dict(patchSha256=patches,negativeControl=negative,regression=regression,
        upstreamTests=upstream,cdxlDecoderDisabled=True)

def command(*args):
    result=subprocess.run(args,cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=90)
    require(result.returncode==0,'artifact_fact_command_failed')
    return result.stdout

def package_inventory(packages):
    versions={}
    for row in packages.splitlines():
        name,version,source=row.split('\t')
        name=name.split(':')[0]
        require(name not in versions,'duplicate_package_identity')
        versions[name]=dict(version=version,source=source)
    require(versions.get('libfreetype6',{}).get('version')=='2.15.0-0nkw1'
        and versions.get('libexpat1',{}).get('version')=='2.10.0-0nkw4','security_library_version_mismatch')
    return versions

def validate_images(metadata,source):
    require(len(metadata)==2,'two_artifacts_required')
    architecture=metadata[0].get('Architecture')
    require(architecture in ('amd64','arm64'),'qualified_architecture_required')
    require(all(m.get('Architecture')==architecture and m.get('Config',{}).get('User')=='65533:65533'
        and m.get('Config',{}).get('Labels',{}).get('org.opencontainers.image.revision')==source
        for m in metadata),'artifact_binding_failed')
    return architecture

def validate_media_library_abi(abi):
    require(abi==dict(mediaLibraryVersions=True,freetype='2.15.0',expat='2.10.0',
        expatXmlCharBytes=1,expatUnicodeOutput=False,abiProbePassed=True),'actual_library_abi_failed')
    return abi


def production_fingerprint():
    paths=['src/main','pom.xml','frontend','.github/scripts','.github/deploy','.github/workflows',
        '.github/security/trivy-database.json']
    rows=command('git','ls-tree','-r','-z','HEAD','--',*paths).split(b'\0')
    entries=[]
    for row in rows:
        if not row:continue
        metadata,path=row.split(b'\t',1);mode,kind,blob=metadata.split()
        require(kind==b'blob','unexpected_production_tree_entry')
        entries.append((path,blob))
    raw=subprocess.run(['git','cat-file','--batch'],cwd=ROOT,input=b''.join(blob+b'\n' for _,blob in entries),
        stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=90).stdout
    digest=hashlib.sha256();offset=0
    for path,blob in entries:
        end=raw.index(b'\n',offset);header=raw[offset:end].split()
        require(header[:2]==[blob,b'blob'],'source_blob_mismatch')
        size=int(header[2]);data=raw[end+1:end+1+size];offset=end+2+size
        require(len(data)==size,'source_blob_truncated')
        digest.update(path+b'\0'+size.to_bytes(8,'big')+data)
    require(offset==len(raw),'unexpected_source_blob_output')
    return dict(sha256=digest.hexdigest(),files=len(entries),scope=paths,
        dispositionPoliciesExcluded=True,internalFilesExcluded=True)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('deployment');parser.add_argument('qualification');parser.add_argument('source');parser.add_argument('output')
    args=parser.parse_args()
    require(platform.system()=='Linux','native_linux_required')
    for image in (args.deployment,args.qualification):require(re.fullmatch(r'sha256:[0-9a-f]{64}',image),'exact_image_required')
    require(re.fullmatch(r'[0-9a-f]{40}',args.source),'exact_source_required')
    require(command('git','rev-parse','HEAD').decode().strip()==args.source
        and not command('git','status','--porcelain').strip(),'clean_source_required')
    output=pathlib.Path(args.output);require(not output.exists(),'existing_evidence_must_be_preserved')
    metadata=[json.loads(command('docker','image','inspect',image))[0] for image in (args.deployment,args.qualification)]
    architecture=validate_images(metadata,args.source)
    common=['docker','run','--rm','--network','none','--user','65533:65533','--cap-drop','ALL',
        '--security-opt','no-new-privileges','--read-only','--memory','256m','--cpus','1','--pids-limit','64']
    def inspect(script):return command(*common,'--entrypoint','/bin/sh',args.deployment,'-c',script).decode().strip()
    packages=inspect("dpkg-query -W -f='${binary:Package}\\t${Version}\\t${source:Package}\\n'")
    versions=package_inventory(packages)
    abi=json.loads(command(*common,'--entrypoint','/qualification/media-library-versions',args.qualification))
    validate_media_library_abi(abi)
    allocation=json.loads(command(*common,'--entrypoint','/qualification/allocation-overflow-probe',args.qualification))
    require(allocation==dict(alignedAllocationOverflowRejected=True,cases=30),'aligned_allocation_check_failed')
    backport=EXPAT_SECURITY_PATCHES
    for commit,digest in backport.items():
        require(inspect('sha256sum /provenance/media-libraries/expat-'+commit+'.patch').split()[0]==digest,
            'expat_backport_provenance_mismatch')
    attribute_regression=validate_expat_attribute_regression(
        json.loads(inspect('cat /provenance/media-libraries/expat-attribute-negative.json')),
        json.loads(inspect('cat /provenance/media-libraries/expat-attribute-regression.json')),
        inspect('sha256sum /provenance/media-libraries/expat-attribute-regression.c').split()[0])
    entropy_regression=validate_expat_entropy_regression(
        json.loads(inspect('cat /provenance/media-libraries/expat-entropy-negative.json')),
        json.loads(inspect('cat /provenance/media-libraries/expat-entropy-regression.json')),
        inspect('sha256sum /provenance/media-libraries/expat-entropy-regression.c').split()[0])
    compatibility='6f71b7c60c0fedd8de8840ebaadd17fd3401b5b33a501655de8d2c7538b74418'
    require(inspect('sha256sum /provenance/media-libraries/expat-2.10-regression-compat.patch').split()[0]==compatibility,
        'expat_regression_compatibility_provenance_mismatch')
    components={}
    probes={
        'dpkgSource':'/usr/bin/dpkg-source',
        'dpkgSourceV2':'/usr/share/perl5/Dpkg/Source/Package/V2.pm',
        'infocmp':'/usr/bin/infocmp','tic':'/usr/bin/tic','aptKey':'/usr/bin/apt-key',
        'perl':'/usr/bin/perl','tar':'/usr/bin/tar','mount':'/usr/bin/mount','nsenter':'/usr/bin/nsenter',
        'login':'/usr/bin/login','newgidmap':'/usr/bin/newgidmap','newgidmapSbin':'/usr/sbin/newgidmap',
        'chown':'/usr/bin/chown','chgrp':'/usr/bin/chgrp','diff3':'/usr/bin/diff3',
        'sort':'/usr/bin/sort','uniq':'/usr/bin/uniq','unexpand':'/usr/bin/unexpand',
        'systemdHomed':'/usr/lib/systemd/systemd-homed','systemdOomd':'/usr/lib/systemd/systemd-oomd',
        'systemdJournald':'/usr/lib/systemd/systemd-journald','nscd':'/usr/sbin/nscd',
        'systemdGptAutoGenerator':'/usr/lib/systemd/system-generators/systemd-gpt-auto-generator',
        'systemdGptAutoGeneratorLegacy':'/lib/systemd/system-generators/systemd-gpt-auto-generator',
        'xmlwf':'/usr/bin/xmlwf','xmlwfLocal':'/usr/local/bin/xmlwf',
        'gpgtar':'/usr/bin/gpgtar','gpgtarLocal':'/usr/local/bin/gpgtar',
        'pngimage':'/usr/bin/pngimage','pnm2png':'/usr/bin/pnm2png','bzip2recover':'/usr/bin/bzip2recover'}
    for name,path in probes.items():
        # Paths are the fixed developer-owned constants above, never caller input.
        value=inspect(f"if test -e {path} || test -L {path}; then printf present; else printf absent; fi")
        require(value in ('present','absent'),'unexpected_component_fact')
        components[name]=dict(path=path,absent=value=='absent')
    # Expat's affected CLI is disabled in our library build. Check the final
    # artifact as well, including alternate paths and dangling symbolic links.
    xmlwf=inspect("find /usr /opt /jdk -xdev -name 'xmlwf*' -print -quit")
    components['xmlwfInventory']=dict(scope=['/usr','/opt','/jdk'],absent=not xmlwf)
    # A source-package finding against gpgv can affect the separate gpgtar
    # extractor. Package names alone cannot establish that the tool is absent.
    gpgtar=inspect("find /usr /opt /jdk -xdev -name 'gpgtar*' -print -quit")
    components['gpgtarInventory']=dict(scope=['/usr','/opt','/jdk'],absent=not gpgtar)
    privileged=inspect("find /usr /opt /jdk -xdev -type f -perm /6000 -print -quit")
    fonts=inspect("find /etc/fonts /usr/share/fonts /usr/share/fontconfig -type f \\( ! -uid 0 -o -perm /022 \\) -print -quit")
    font_sizes=[int(value) for value in inspect('find /etc/fonts /usr/share/fontconfig -type f -exec stat -c %s {} +').splitlines()]
    require(font_sizes and all(value>=0 for value in font_sizes),'font_configuration_inventory_missing')
    linkage=inspect('cat /provenance/runtime-linkage.txt')
    codec_config=inspect('cat /provenance/ffmpeg-config.mak')
    ffmpeg_security=validate_ffmpeg_security(
        {commit:inspect('sha256sum /provenance/ffmpeg-security/'+commit+'.patch').split()[0]
            for commit in FFMPEG_SECURITY_PATCHES},
        json.loads(inspect('cat /provenance/ffmpeg-security/negative-control.json')),
        json.loads(inspect('cat /provenance/ffmpeg-security/regression.json')),
        json.loads(inspect('cat /provenance/ffmpeg-security/upstream-tests.json')),codec_config)
    # Retain only a bound, never host DNS names, addresses or resolver contents.
    resolver=inspect('cat /etc/resolv.conf')
    search_domains=[]
    for line in resolver.splitlines():
        fields=line.split('#',1)[0].split()
        if fields and fields[0] in ('search','domain'):search_domains.extend(fields[1:])
    resolver_bounded=len(search_domains)<=6 and all(len(name)<180 for name in search_domains)
    del resolver,search_domains
    removals=inspect('cat /provenance/removed-runtime-tools.sha256')
    full_bundle={}
    if inspect('if test -x /usr/local/bin/redis-server && test -x /usr/sbin/nginx; then printf full; else printf native; fi')=='full':
        bundle_linkage=inspect('LD_LIBRARY_PATH=/opt/pdf/runtime/lib/server:/jdk/lib/server ldd /usr/sbin/nginx /usr/local/bin/redis-server /jdk/lib/server/libjvm.so /opt/pdf/runtime/lib/libfontmanager.so /opt/video/tools/bin/ffmpeg')
        require('not found' not in bundle_linkage,'full_bundle_linkage_unresolved')
        bitness=inspect('getconf LONG_BIT')
        codec_source=inspect('sha256sum /provenance/openh264-source/openh264_2.6.0+dfsg.orig.tar.xz').split()[0]
        codec_hashes=inspect('sha256sum /opt/video/tools/libopenh264.so.8 /usr/lib/*-linux-gnu/libopenh264.so.2.6.0').splitlines()
        require(len(codec_hashes)==2 and codec_hashes[0].split()[0]==codec_hashes[1].split()[0],
            'source_built_codec_copy_mismatch')
        full_bundle=dict(gnutlsNotLinked='gnutls' not in bundle_linkage.casefold(),
            elfBpfNotLinked=not any(name in bundle_linkage.casefold() for name in ('libelf','libbpf')),
            native64BitAbi=bitness=='64',
            openh264SourceSha256=codec_source,
            openh264SourceCopiesMatch=True)
        edge=inspect('cat /app/nginx.conf').encode()
        edge_source=(ROOT/'.github/deploy/managed-preview/nginx.conf').read_bytes()
        full_bundle.update(validate_nginx_configuration(edge,edge_source,
            inspect('stat -c %u:%g:%a /app/nginx.conf')))
        service_boundary=inspect('sha256sum /opt/operations/service-boundary').split()[0]
        require(re.fullmatch('[0-9a-f]{64}',service_boundary)
            and metadata[0]['Config']['Entrypoint']==['/opt/operations/service-boundary'],
            'managed_service_boundary_artifact_missing')
        full_bundle.update(serviceBoundaryArtifactSha256=service_boundary,serviceBoundaryEntryPoint=True)
        disclosure_resolver=inspect('sha256sum /app/resolve-disclosure.sh').split()[0]
        require(disclosure_resolver==hashlib.sha256((ROOT/'.github/deploy/managed-preview/resolve-disclosure.sh').read_bytes()).hexdigest(),
            'managed_disclosure_resolver_source_mismatch')
        require(inspect('stat -c %u:%g:%a /app/resolve-disclosure.sh')=='0:0:755',
            'managed_disclosure_resolver_custody_mismatch')
        full_bundle.update(disclosureResolverSha256=disclosure_resolver,
            disclosureResolverMatchesSource=True,disclosureResolverRootOwned=True)
    locales={key:None for key in ('LANG','LC_ALL','LANGUAGE','LOCALDOMAIN')}
    for entry in metadata[0]['Config'].get('Env',[]):
        key,_,value=entry.partition('=')
        if key in locales:locales[key]=value
    locale_safe=all(locales[key] in (None,'','C','C.UTF-8','C.utf8','POSIX') for key in ('LANG','LC_ALL'))
    locale_safe=locale_safe and not locales['LANGUAGE'] and not locales['LOCALDOMAIN']
    name='native-facts-'+uuid.uuid4().hex
    temporary_parent=pathlib.Path(os.environ['RUNNER_TEMP']).resolve()
    with tempfile.TemporaryDirectory(prefix='native-facts-',dir=temporary_parent) as directory:
        jar=pathlib.Path(directory)/'application.jar'
        created=False
        try:
            size=int(inspect('stat -c %s /application.jar'));require(0<size<=256*1024*1024,'application_size_out_of_bounds')
            command('docker','create','--name',name,'--network','none','--read-only',args.deployment);created=True
            command('docker','cp',name+':/application.jar',str(jar))
            require(jar.stat().st_size==size,'copied_artifact_size_mismatch')
            with zipfile.ZipFile(jar) as archive:
                dependencies=sorted(n for n in archive.namelist() if n.startswith('BOOT-INF/lib/') and n.endswith('.jar'))
                require(len(dependencies)>=200,'packaged_dependencies_missing')
                sqlite=any('sqlite' in n.casefold() for n in dependencies)
            jar_sha=hashlib.sha256(jar.read_bytes()).hexdigest()
            spec=importlib.util.spec_from_file_location('runtime_symbols',ROOT/'.github/scripts/runtime-symbol-audit.py')
            symbols=importlib.util.module_from_spec(spec);spec.loader.exec_module(symbols)
            symbol_audit=symbols.audit(args.deployment,name,jar,directory,architecture,bool(full_bundle),inspect)
        finally:
            if created:command('docker','rm',name)
    receipt=dict(schemaVersion=1,source=args.source,deploymentImage=args.deployment,qualificationImage=args.qualification,
        architecture=architecture,imageUser='65533:65533',productionSourceFingerprint=production_fingerprint(),
        packageInventorySha256=hashlib.sha256(packages.encode()).hexdigest(),packages=versions,
        mediaLibraryAbi=abi,expatBackportPatchSha256=backport,alignedAllocationCheck=allocation,
        expatRegressionApiCompatibilitySha256=compatibility,expatAttributeRegression=attribute_regression,
        expatEntropyRegression=entropy_regression,
        ffmpegSecurity=ffmpeg_security,
        components=components,setuidSetgidFilesAbsent=not privileged,
        fontConfigurationRootOwnedAndNotWritable=not fonts,defaultLocaleInputsRestricted=locale_safe,
        fontConfigurationLargestBytes=max(font_sizes),fontConfigurationTotalBytes=sum(font_sizes),
        ffmpegIconvDisabled='!CONFIG_ICONV=yes' in codec_config.splitlines(),
        ffmpegOpenSslDisabled='!CONFIG_OPENSSL=yes' in codec_config.splitlines()
            and '!CONFIG_TLS_PROTOCOL=yes' in codec_config.splitlines(),
        nativeLinkageMentionsOpenSsl='libssl.so' in linkage or 'libcrypto.so' in linkage,
        resolverSearchDomainsBounded=resolver_bounded,
        nativeLinkageMentionsSqlite='sqlite' in linkage.casefold(),sqliteApplicationDependencyPresent=sqlite,
        applicationJarSha256=jar_sha,packagedJavaDependencies=len(dependencies),
        runtimeToolRemovalInventorySha256=hashlib.sha256(removals.encode()).hexdigest(),
        healthCheck=metadata[0]['Config'].get('Healthcheck',{}),
        fullHostedBundle=full_bundle,
        glibcInputAudit=symbol_audit,
        liveDataOrProviderAccess=False,rawLogsOrEnvironmentValuesRetained=False,
        riskDispositionsApproved=False,releaseGatePassed=False)
    output.parent.mkdir(parents=True,exist_ok=True)
    with output.open('x') as file:file.write(json.dumps(receipt,indent=2)+'\n')
    print(json.dumps(dict(nativeArtifactFacts=True,source=args.source,image=args.deployment,
        architecture=architecture,riskDispositionsApproved=False,releaseGatePassed=False)))

if __name__=='__main__':main()
