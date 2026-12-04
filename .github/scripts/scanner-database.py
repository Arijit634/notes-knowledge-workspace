#!/usr/bin/env python3
"""Bind scan/cache evidence to one immutable official vulnerability database."""
import argparse
import datetime
import hashlib
import json
import pathlib
import re

POLICY=pathlib.Path(__file__).resolve().parents[1]/'security/trivy-database.json'
BINDING='nkw-database-selection.json'

def require(value,code):
    if not value:raise ValueError(code)

def selection(path=POLICY):
    raw=path.read_bytes();value=json.loads(raw)
    require(set(value)=={'schemaVersion','repository','digest','selectedAt'}
        and value['schemaVersion']==1,'unsupported_scanner_database_policy')
    require(value['repository']=='ghcr.io/aquasecurity/trivy-db'
        and isinstance(value['digest'],str) and re.fullmatch('sha256:[0-9a-f]{64}',value['digest']),
        'immutable_official_scanner_database_required')
    selected=datetime.datetime.fromisoformat(value['selectedAt'].replace('Z','+00:00'))
    require(selected.tzinfo is not None,'scanner_database_selection_time_required')
    return dict(reference=value['repository']+'@'+value['digest'],policySha256=hashlib.sha256(raw).hexdigest())

def cache_arguments(cache,path=POLICY):
    chosen=selection(path);metadata=cache/'db/metadata.json';binding=cache/BINDING
    arguments=['--db-repository',chosen['reference']]
    if metadata.exists():
        require(binding.is_file() and json.loads(binding.read_text())==chosen,
            'scanner_database_cache_binding_mismatch')
        arguments.append('--skip-db-update')
    else:require(not binding.exists(),'scanner_database_cache_incomplete')
    return arguments

def bind_cache(cache,path=POLICY):
    chosen=selection(path);metadata=cache/'db/metadata.json';binding=cache/BINDING
    require(metadata.is_file() and json.loads(metadata.read_text()).get('Version')==2,
        'scanner_database_metadata_missing')
    if binding.exists():require(json.loads(binding.read_text())==chosen,'scanner_database_cache_binding_mismatch')
    else:
        with binding.open('x',encoding='utf8',newline='\n') as output:output.write(json.dumps(chosen,sort_keys=True)+'\n')
    return chosen

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--cache',type=pathlib.Path,required=True)
    args=parser.parse_args()
    for argument in cache_arguments(args.cache):print(argument)

if __name__=='__main__':main()
