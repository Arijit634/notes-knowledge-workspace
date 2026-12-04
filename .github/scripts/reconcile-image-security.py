#!/usr/bin/env python3
"""Reconcile an exact image scan with reviewed, expiring applicability evidence.

The original scanner report is never rewritten. Unrecognized findings, changed
code/packages, absent controls and expired reviews fail closed. This is not a
severity filter or an ignore-unfixed mechanism.
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import pathlib
import re

ROOT=pathlib.Path(__file__).resolve().parents[2]
_database_spec=importlib.util.spec_from_file_location('scanner_database',ROOT/'.github/scripts/scanner-database.py')
scanner_database=importlib.util.module_from_spec(_database_spec);_database_spec.loader.exec_module(scanner_database)


def require(value, code):
    if not value:
        raise ValueError(code)


def identity(row):
    return (row['VulnerabilityID'],row['PkgName'],row['InstalledVersion'],row['Severity'])


def controls(facts, smoke):
    events={row['step']:row for row in smoke['events']}
    audit=facts.get('glibcInputAudit',{})
    audited=(audit.get('image')==facts['deploymentImage'] and audit.get('architecture')==facts['architecture']
        and audit.get('selectedRuntimeAndLinkageInspected') is True and audit.get('vulnerableLibcPresent') is True
        and audit.get('inspectedElfFiles',0)>=10 and audit.get('copiedNativeCodeExecuted') is False
        and audit.get('runtimeCredentialsUsed') is False and audit.get('glibcDeclaredFixed') is False
        and bool(re.fullmatch('[0-9a-f]{64}',audit.get('inventorySha256',''))))
    regex=audit.get('regexConsumers');wide=audit.get('wideScanfConsumers')
    # Java and PCRE regex are distinct from libc's affected POSIX regex. The
    # only permitted libc consumer is the full bundle's source-bound Bash
    # supervisor, whose fixed operator-only checks finish before app startup.
    # An unexpected native/JNI consumer fails; it is never silently excluded.
    restricted_regex=(isinstance(regex,list) and (not regex or
        audit.get('supervisorScriptMatchesSource') is True and bool(facts.get('fullHostedBundle'))
        and all(r.get('path')=='/bin/bash' and r.get('regex') for r in regex)))
    file_streams=audit.get('cxxFileStreamConsumers')
    return {
        'glibcWideScanfNotReferenced':audited and isinstance(wide,list) and not wide,
        'glibcGlobNotReferenced':audited and audit.get('globImportAuditVersion')==1
            and isinstance(audit.get('globConsumers'),list) and not audit['globConsumers'],
        # The full profile imports glob only for operator-owned configuration
        # loading in Redis/Nginx. Request data cannot select either config file.
        # Any new caller still blocks this narrowly scoped assessment.
        'glibcGlobConfigurationOnly':audited and audit.get('globImportAuditVersion')==1
            and isinstance(audit.get('globConsumers'),list)
            and len(audit['globConsumers'])==2
            and {r.get('path') for r in audit['globConsumers']}=={'/usr/local/bin/redis-server','/usr/sbin/nginx'}
            and audit.get('supervisorScriptMatchesSource') is True
            and facts.get('fullHostedBundle',{}).get('nginxRestrictedRouting') is True
            and facts['fullHostedBundle'].get('nginxConfigurationMatchesSource') is True
            and facts['fullHostedBundle'].get('nginxConfigurationRootOwned') is True
            and facts['fullHostedBundle'].get('nginxConfigurationSha256')==hashlib.sha256(
                (ROOT/'.github/deploy/managed-preview/nginx.conf').read_bytes().replace(b'\r\n',b'\n').rstrip(b'\n')).hexdigest()
            and bool(smoke['resourceMeasurements'])
            and all(row.get('privateListenersLoopbackOnly') is True for row in smoke['resourceMeasurements']),
        'opensslPemInfoNotReferenced':audited and audit.get('pemInfoImportAuditVersion')==1
            and audit.get('pemInfoConsumers')==[],
        'expatFontConfigurationOnly':audited and audit.get('expatImportAuditVersion')==1
            and isinstance(audit.get('expatConsumers'),list)
            and all(row.get('expat') and re.fullmatch(
                r'/(?:usr/)?lib/(?:x86_64|aarch64)-linux-gnu/libfontconfig\.so(?:\.1(?:\.\d+)*)?',row.get('path',''))
                for row in audit['expatConsumers'])
            and facts.get('fontConfigurationRootOwnedAndNotWritable') is True
            and 0<facts.get('fontConfigurationLargestBytes',0)<=65536
            and 0<facts.get('fontConfigurationTotalBytes',0)<=1048576
            and facts.get('defaultLocaleInputsRestricted') is True,
        'libzstdNotReferenced':audited and audit.get('zstdImportAuditVersion')==1
            and audit.get('zstdConsumers')==[] and audit.get('linkageMentionsZstd') is False,
        'liblzmaNotReferenced':audited and audit.get('lzmaImportAuditVersion')==1
            and audit.get('lzmaConsumers')==[] and audit.get('linkageMentionsLzma') is False,
        'libseccompNotReferenced':audited and audit.get('seccompImportAuditVersion')==1
            and audit.get('seccompConsumers')==[] and audit.get('linkageMentionsLibseccomp') is False,
        'expatNarrowOutputVerified':facts.get('mediaLibraryAbi',{}).get('abiProbePassed') is True
            and facts['mediaLibraryAbi'].get('expatXmlCharBytes')==1
            and facts['mediaLibraryAbi'].get('expatUnicodeOutput') is False,
        'glibcRegexInputsRestricted':audited and restricted_regex,
        'libstdcxxFileStreamsNotReferenced':audited and audit.get('cxxImportAuditVersion')==1
            and audit.get('libstdcxxPresent') is True and audit.get('libstdcxxDeclaredFixed') is False
            and isinstance(file_streams,list) and not file_streams,
        'numericUnprivilegedImage':facts['imageUser']=='65533:65533',
        'setuidSetgidAbsent':facts['setuidSetgidFilesAbsent'] is True,
        'trustedFontConfiguration':facts['fontConfigurationRootOwnedAndNotWritable'] is True,
        'boundedFontConfiguration':0<facts.get('fontConfigurationLargestBytes',0)<=65536
            and 0<facts.get('fontConfigurationTotalBytes',0)<=1048576,
        'ffmpegIconvDisabled':facts.get('ffmpegIconvDisabled') is True,
        'resolverSearchDomainsBounded':facts.get('resolverSearchDomainsBounded') is True,
        'opensslNotLinkedInMedia':facts.get('ffmpegOpenSslDisabled') is True
            and facts.get('nativeLinkageMentionsOpenSsl') is False,
        'opensslNotLoadedInWorkload':bool(smoke['resourceMeasurements']) and all(
            row.get('javaProcessesInspected',0)>0 and row.get('opensslLoaded') is False for row in smoke['resourceMeasurements']),
        'restrictedLocaleInputs':facts['defaultLocaleInputsRestricted'] is True,
        'alignedAllocationOverflowRejected':facts.get('alignedAllocationCheck')==dict(alignedAllocationOverflowRejected=True,cases=30),
        'freetype215Verified':facts.get('mediaLibraryAbi',{}).get('abiProbePassed') is True
            and facts['mediaLibraryAbi']['freetype']=='2.15.0',
        'expat210BackportVerified':facts.get('mediaLibraryAbi',{}).get('abiProbePassed') is True
            and facts['mediaLibraryAbi']['expat']=='2.10.0'
            and facts.get('expatRegressionApiCompatibilitySha256')=='6f71b7c60c0fedd8de8840ebaadd17fd3401b5b33a501655de8d2c7538b74418'
            and facts.get('expatBackportPatchSha256')=={
                'bf26290d2f021111cf806753dcb87d165f53571b':'56b71deecec296aba42cd80ebde30215527aec9fa5c3ea183d0a056f2bb1520e',
                '3d77567612994172f9d09b46f31bb604e16fb08d':'42caed50fae3f88186155b0c4280025a89913a83aed2a02986b545e0a8d1e7ed',
                '05075975dc246f5f6c0757d532f22f518850e7af':'89d6e66a1c346ffcb57abfaf5fc6b251b351d6dcc778270e09ea513ab9e4eb89',
                'accaab524822d6191bc2ddbeeb7f01e0a56c37fc':'1fdb79a47cb5e5c57b5f39f4e462541d2fb5784bf6d4fcdc0496bcbb28e6a2a0',
                '307189a1aca41873aed81df4640a8f60874fc5e2':'9db33d71c4e09e238ee96e94ce37d6037c6a4a5a4184963ae8db21847b107b27',
                '37ab297fd1a32f6e22192ab881b24cb46b9abf82':'0d72801b3425e21df43ed248a48457844b1af4bf19aac9480104346aa996d179'},
        'expatAttributeDeduplicationVerified':facts.get('expatAttributeRegression')==dict(
            negativeControl=dict(unpatchedDuplicateAttributeGrowthObserved=True,duplicates=8192,cases=2),
            regression=dict(expatDuplicateAttributeRegression=True,duplicates=8192,cases=3,
                allocationCeilingBytes=65536,firstDeclarationPreserved=True),
            sourceSha256=hashlib.sha256((ROOT/'src/main/native/expat-attribute-regression.c').read_bytes()).hexdigest()),
        'expatEntropyShortReadsVerified':facts.get('expatEntropyRegression')==dict(
            negativeControl=dict(unpatchedShortReadFailureObserved=True,bytes=16,bytesRead=3,readCalls=1),
            regression=dict(expatEntropyShortReadRegression=True,cases=6,bytes=16,
                shortReadsCompleted=True,interruptionsRetried=True,eofAndErrorsFailClosed=True,
                descriptorAlwaysClosed=True),
            sourceSha256=hashlib.sha256((ROOT/'src/main/native/expat-entropy-regression.c').read_bytes()).hexdigest()),
        'sqliteNotLinkedOrPackaged':facts['nativeLinkageMentionsSqlite'] is False
            and facts['sqliteApplicationDependencyPresent'] is False,
        'sqliteNotLoadedInWorkload':bool(smoke['resourceMeasurements']) and all(
            row.get('javaProcessesInspected',0)>0 and row.get('sqliteLoaded') is False for row in smoke['resourceMeasurements']),
        'nativeStartupQualified':events.get('production_startup',{}).get('nativePreflight') is True,
        'ownerAndCsrfQualified':events.get('authorized_storage',{}).get('crossOwnerDenied') is True
            and events.get('authorized_storage',{}).get('csrfRequired') is True,
        'publicDenialQualified':events.get('public_generation_denial',{}).get('anonymousDenied') is True,
        'publicPrivateSeparationQualified':events.get('public_private_separation',{}).get('privateResourceDenied') is True,
        'gnutlsNotLinkedInFullBundle':facts.get('fullHostedBundle',{}).get('gnutlsNotLinked') is True,
        'elfBpfNotLinkedInFullBundle':facts.get('fullHostedBundle',{}).get('elfBpfNotLinked') is True,
        'native64BitAbi':facts.get('fullHostedBundle',{}).get('native64BitAbi') is True,
        'nginxUbuntuSecurityBackportVerified':all(
            facts.get('packages',{}).get(name)==dict(version='1.24.0-2ubuntu7.21',source='nginx')
            for name in ('nginx','nginx-common')),
        'nginxTlsEarlyDataUnavailable':facts.get('fullHostedBundle',{}).get('nginxHttpOnly') is True
            and facts['fullHostedBundle'].get('nginxConfigurationMatchesSource') is True
            and facts['fullHostedBundle'].get('nginxConfigurationRootOwned') is True
            and facts['fullHostedBundle'].get('nginxConfigurationSha256')==hashlib.sha256(
                (ROOT/'.github/deploy/managed-preview/nginx.conf').read_bytes().replace(b'\r\n',b'\n').rstrip(b'\n')).hexdigest(),
        'nginxRestrictedRoutingVerified':facts.get('fullHostedBundle',{}).get('nginxConfigurationMatchesSource') is True
            and facts['fullHostedBundle'].get('nginxConfigurationRootOwned') is True
            and facts['fullHostedBundle'].get('nginxRestrictedRouting') is True
            and facts['fullHostedBundle'].get('nginxConfigurationSha256')==hashlib.sha256(
                (ROOT/'.github/deploy/managed-preview/nginx.conf').read_bytes().replace(b'\r\n',b'\n').rstrip(b'\n')).hexdigest()
            and audit.get('supervisorScriptMatchesSource') is True,
        'managedServiceBoundaryQualified':facts.get('fullHostedBundle',{}).get('serviceBoundaryEntryPoint') is True
            and bool(re.fullmatch('[0-9a-f]{64}',facts.get('fullHostedBundle',{}).get('serviceBoundaryArtifactSha256','')))
            and smoke.get('managedWritableHostProfile') is True and smoke.get('managedServiceKernelBoundary') is True
            and bool(smoke['resourceMeasurements'])
            and all(row.get('managedProcessBoundaryVerified') is True for row in smoke['resourceMeasurements']),
        'upstreamOpenH26426Verified':facts.get('fullHostedBundle',{}).get('openh264SourceCopiesMatch') is True
            and facts.get('fullHostedBundle',{}).get('openh264SourceSha256')=='52fc65775e03abe70f3f453c3c57fa7b31c71fe240de84da53d75f2ddc7dd519',
        **{name+'Absent':value['absent'] is True for name,value in facts['components'].items()},
    }


def reconcile(scan,facts,smoke,policy,today=None):
    now=(datetime.datetime.combine(today,datetime.time(12),datetime.timezone.utc) if today is not None
        else datetime.datetime.now(datetime.timezone.utc))
    today=now.date()
    image=scan['image']
    require(re.fullmatch(r'sha256:[0-9a-f]{64}',image),'exact_image_required')
    require(facts['deploymentImage']==image==smoke['deploymentImage'],'evidence_image_mismatch')
    require(scan['scanExit'] in (0,1) and scan['javaPackagesAnalyzed']>=200
        and scan['osPackagesAnalyzed']>0,'scan_coverage_missing')
    chosen=scanner_database.selection()
    require(scan.get('databaseReference')==chosen['reference']
        and scan.get('databasePolicySha256')==chosen['policySha256'],'scanner_database_selection_mismatch')
    updated=datetime.datetime.fromisoformat(scan['database']['UpdatedAt'].replace('Z','+00:00'))
    downloaded=datetime.datetime.fromisoformat(scan['database']['DownloadedAt'].replace('Z','+00:00'))
    require(updated.tzinfo is not None and downloaded.tzinfo is not None
        and -300<=(now-updated).total_seconds()<=172800
        and -300<=(now-downloaded).total_seconds()<=129600,'fresh_vulnerability_database_required')
    require(scan['secretFindingCount']==0 and not scan['secretFindings'],'secret_gate_failed')
    require(not scan['misconfigurations'],'configuration_gate_failed')
    require(scan['javaVulnerabilityCount']==0,'application_dependency_gate_failed')
    require(smoke['passed'] is True and smoke['productionJar'] is True
        and not smoke.get('feasibilityOnly',False),'full_runtime_evidence_missing')
    require(policy['schemaVersion']==1 and policy['purpose']=='exact-native-runtime-applicability',
        'unsupported_disposition_policy')
    require(policy['productionSourceSha256']==facts['productionSourceFingerprint']['sha256'],
        'reviewed_production_source_changed')
    require(facts['architecture'] in policy['architectures'],'unreviewed_architecture')
    active=controls(facts,smoke)
    if 'glibcInputAudit' in facts:
        require(active['glibcWideScanfNotReferenced'] and active['glibcRegexInputsRestricted'],
            'unreviewed_glibc_input_path')
        require(active['libstdcxxFileStreamsNotReferenced'],'unreviewed_libstdcxx_file_stream_path')
    if 'serviceBoundaryArtifactSha256' in facts.get('fullHostedBundle',{}):
        require(active['managedServiceBoundaryQualified'],'managed_service_boundary_evidence_missing')
    findings=scan['vulnerabilities']
    require(scan['scanExit']==0 or findings,'scanner_failed_without_findings')
    require(sum(scan['vulnerabilityCounts'].values())==len(findings),'scan_count_mismatch')
    rules={}
    for row in policy['findings']:
        key=identity(row)
        require(key not in rules,'duplicate_disposition')
        reviewed=datetime.date.fromisoformat(row['reviewedOn'])
        expires=datetime.date.fromisoformat(row['expiresOn'])
        require(reviewed<=today<=expires and 0<(expires-reviewed).days<=7,'disposition_expired_or_unreviewed')
        require(row['kind'] in ('upstream-fixed','component-not-shipped','unreachable-precondition','bounded-nonblocker'),
            'unsupported_disposition')
        require(all(isinstance(row.get(field),str) and len(row[field])>=12
            for field in ('rationale','compensatingControls','owner','remediationTarget')),'incomplete_disposition')
        require(row['references'] and all(re.fullmatch(r'https://(?:security-tracker\.debian\.org|github\.com|freetype\.org|openssl-library\.org)/[^\s]+|https://ubuntu\.com/security/(?:CVE-\d{4}-\d+|notices/USN-\d+-\d+)',url)
            for url in row['references']),'primary_evidence_required')
        require(row['requiredControls'] and all(active.get(name) is True for name in row['requiredControls']),
            'required_control_missing')
        rules[key]=row
    dispositions=[];unknown=[]
    for finding in findings:
        key=identity(finding)
        version=facts['packages'].get(finding['PkgName'],{}).get('version')
        require(version==finding['InstalledVersion'],'package_evidence_mismatch')
        if key not in rules:
            unknown.append(dict(zip(('finding','package','version','severity'),key)))
        else:
            row=rules[key]
            dispositions.append(dict(finding=key[0],package=key[1],version=key[2],severity=key[3],
                kind=row['kind'],owner=row['owner'],reviewedOn=row['reviewedOn'],expiresOn=row['expiresOn']))
    # A stale row is also a changed-artifact signal, not an automatic renewed review.
    require(set(rules).issubset({identity(row) for row in findings}),'reviewed_finding_set_changed')
    return dict(schemaVersion=1,image=image,source=facts['source'],architecture=facts['architecture'],
        rawScannerExit=scan['scanExit'],rawVulnerabilityCounts=scan['vulnerabilityCounts'],
        findingsRetained=len(findings),dispositions=dispositions,unreviewedFindings=unknown,
        secrets=0,misconfigurations=0,applicationVulnerabilities=0,
        productionSourceSha256=policy['productionSourceSha256'],
        databaseReference=chosen['reference'],databasePolicySha256=chosen['policySha256'],
        releaseSecurityReconciled=not unknown,scannerFindingsSuppressed=False,
        publicLaunchApproved=False,liveProviderQualified=False)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for name in ('scan','facts','smoke','policy','output'):parser.add_argument(name,type=pathlib.Path)
    args=parser.parse_args()
    require(not args.output.exists(),'existing_evidence_must_be_preserved')
    paths=(args.scan,args.facts,args.smoke,args.policy)
    payloads=[path.read_bytes() for path in paths]
    result=reconcile(*(json.loads(raw) for raw in payloads))
    result['inputSha256']={name:hashlib.sha256(raw).hexdigest()
        for name,raw in zip(('scan','facts','smoke','policy'),payloads)}
    with args.output.open('x') as output:output.write(json.dumps(result,indent=2)+'\n')
    print(json.dumps(dict(image=result['image'],reviewedFindings=len(result['dispositions']),
        unreviewedFindings=len(result['unreviewedFindings']),releaseSecurityReconciled=result['releaseSecurityReconciled'])))
    require(result['releaseSecurityReconciled'],'unreviewed_security_findings')


if __name__=='__main__':main()
