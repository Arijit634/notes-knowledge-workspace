"""FAST symbol parser regressions. No Docker, copied code or provider calls."""
import importlib.util,pathlib,subprocess,sys,tempfile,unittest
spec=importlib.util.spec_from_file_location('audit',pathlib.Path(__file__).with_name('runtime-symbol-audit.py'))
audit=importlib.util.module_from_spec(spec);spec.loader.exec_module(audit)
class RuntimeSymbolImports(unittest.TestCase):
    def test_xml_zstd_and_lzma_consumers_are_detected_without_counting_definitions(self):
        names=['XML_ParserCreate','XML_Parse','XML_StopParser','ZSTD_decompress','lzma_code']
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+name+'@VERSION' for name in names)
        result=audit.references(data)
        self.assertEqual(['XML_Parse','XML_ParserCreate','XML_StopParser'],result['expat'])
        self.assertEqual(['ZSTD_decompress'],result['zstd']);self.assertEqual(['lzma_code'],result['lzma'])
        for name,field in [('XML_Parse','expat'),('ZSTD_decompress','zstd'),('lzma_code','lzma')]:
            self.assertEqual([],audit.references(' 12: 123 4 FUNC GLOBAL DEFAULT 12 '+name+'@@VERSION')[field])
    def test_pem_info_api_imports_are_distinct_from_safe_readers_and_definitions(self):
        names=sorted(audit.PEM_INFO)
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+name+'@OPENSSL_3.0.0' for name in names)
        self.assertEqual(names,audit.references(data)['pemInfoReaders'])
        self.assertEqual([],audit.references(' 12: 123 4 FUNC GLOBAL DEFAULT 12 PEM_X509_INFO_read_bio@@OPENSSL_3.0.0')['pemInfoReaders'])
        self.assertEqual([],audit.references(' 12: 0 0 FUNC GLOBAL DEFAULT UND PEM_read_bio_X509_AUX@OPENSSL_3.0.0')['pemInfoReaders'])
    def test_versioned_regex_and_gnu_entry_points_are_detected(self):
        data=' 12: 0 0 FUNC GLOBAL DEFAULT UND regexec@GLIBC_2.2.5 (2)\n 13: 0 0 FUNC GLOBAL DEFAULT UND re_compile_pattern@GLIBC_2.2.5 (2)'
        self.assertEqual(['re_compile_pattern','regexec'],audit.references(data)['regex'])
    def test_wide_iso_and_variadic_scanf_are_detected(self):
        names=['swscanf','__isoc99_vswscanf','__isoc23_fwscanf','vwscanf','__swscanf_chk']
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+n+'@GLIBC_2.2.5 (2)' for n in names)
        self.assertEqual(sorted(names),audit.references(data)['wideScanf'])
    def test_definitions_are_not_mistaken_for_call_sites(self):
        self.assertEqual(dict(regex=[],wideScanf=[],cxxFileStreams=[],glob=[],seccomp=[],pemInfoReaders=[],expat=[],zstd=[],lzma=[]),audit.references(' 12: 123 4 FUNC GLOBAL DEFAULT 12 regexec@@GLIBC_2.2.5'))
    def test_narrow_scanf_and_java_or_pcre_regex_are_distinct(self):
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+n for n in ['scanf','__isoc99_sscanf','fscanf','pcre2_compile_8','JavaPattern'])
        self.assertEqual(dict(regex=[],wideScanf=[],cxxFileStreams=[],glob=[],seccomp=[],pemInfoReaders=[],expat=[],zstd=[],lzma=[]),audit.references(data))
    def test_glob_imports_are_distinct_from_definitions_and_fnmatch(self):
        names=['glob','glob64','globfree','globfree64']
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+n+'@GLIBC_2.2.5 (2)' for n in names)
        self.assertEqual(names,audit.references(data)['glob'])
        self.assertEqual([],audit.references(' 12: 123 4 FUNC GLOBAL DEFAULT 12 glob@@GLIBC_2.2.5')['glob'])
        self.assertEqual([],audit.references(' 12: 0 0 FUNC GLOBAL DEFAULT UND fnmatch@GLIBC_2.2.5')['glob'])
    def test_libseccomp_imports_are_distinct_from_raw_kernel_seccomp(self):
        names=['seccomp_init','seccomp_rule_add','seccomp_load','seccomp_export_bpf']
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+n+'@LIBSECCOMP_2.0' for n in names)
        self.assertEqual(sorted(names),audit.references(data)['seccomp'])
        self.assertEqual([],audit.references(' 12: 123 4 FUNC GLOBAL DEFAULT 12 seccomp_init')['seccomp'])
        self.assertEqual([],audit.references(' 12: 0 0 FUNC GLOBAL DEFAULT UND prctl@GLIBC_2.2.5')['seccomp'])
    def test_file_stream_abi_names_and_stdio_desynchronization_are_detected(self):
        names=['_ZNSt13basic_filebufIcSt11char_traitsIcEEC1Ev',
            '_ZTVNSt7__cxx1113basic_filebufIwSt11char_traitsIwEEE',
            '_ZNSt14basic_ofstreamIcSt11char_traitsIcEED1Ev',
            '_ZNSt8ios_base15sync_with_stdioEb']
        data='\n'.join(' 12: 0 0 FUNC GLOBAL DEFAULT UND '+name+'@GLIBCXX_3.4 (2)' for name in names)
        self.assertEqual(sorted(names),audit.references(data)['cxxFileStreams'])
        definition=' 12: 123 4 FUNC GLOBAL DEFAULT 12 '+names[0]
        self.assertEqual([],audit.references(definition)['cxxFileStreams'])
    @unittest.skipUnless(sys.platform=='linux','Native Linux ELF metadata qualification')
    def test_real_elf_xml_and_compression_imports_without_execution(self):
        # A shared fixture leaves the external APIs unresolved for metadata-only
        # inspection. It is never loaded and needs no optional library headers.
        source='extern void XML_Parse(void),ZSTD_decompress(void),lzma_code(void);\nvoid probe(void){XML_Parse();ZSTD_decompress();lzma_code();}\n'
        with tempfile.TemporaryDirectory() as directory:
            code=pathlib.Path(directory,'fixture.c');binary=pathlib.Path(directory,'fixture.so');code.write_text(source)
            subprocess.run(['gcc','-shared','-fPIC',str(code),'-o',str(binary)],check=True,capture_output=True)
            result=audit.references(subprocess.check_output(['readelf','--dyn-syms','--wide',str(binary)],text=True))
            for field,name in [('expat','XML_Parse'),('zstd','ZSTD_decompress'),('lzma','lzma_code')]:
                self.assertEqual([name],result[field])

    @unittest.skipUnless(sys.platform=='linux','Native Linux ELF metadata qualification')
    def test_real_cpp_file_stream_and_desynchronization_imports_without_execution(self):
        sources={
            'file':'#include <fstream>\nint main(){std::ofstream f("unused-synthetic-path");f.put(\'x\');}\n',
            'stdio':'#include <iostream>\nint main(){std::ios_base::sync_with_stdio(false);std::cout.put(\'x\');}\n'}
        with tempfile.TemporaryDirectory() as directory:
            for name,source in sources.items():
                code=pathlib.Path(directory,name+'.cc');binary=pathlib.Path(directory,name);code.write_text(source)
                subprocess.run(['g++','-O0',str(code),'-o',str(binary)],check=True,capture_output=True)
                result=audit.references(subprocess.check_output(['readelf','--dyn-syms','--wide',str(binary)],text=True))
                self.assertTrue(result['cxxFileStreams'])
    @unittest.skipUnless(sys.platform=='linux','Native Linux ELF metadata qualification')
    def test_real_elf_imports_detect_both_affected_families_without_execution(self):
        sources={
            'regex':'#include <regex.h>\nint main(void){regex_t p;return regcomp(&p,"fixture",0);}\n',
            'wide':'#include <wchar.h>\nint main(void){char p[128];return swscanf(L"fixture",L"%63s",p);}\n',
            'glob':'#include <glob.h>\nint main(void){glob_t p;return glob("unused-synthetic-path",0,0,&p);}\n'}
        with tempfile.TemporaryDirectory() as directory:
            for name,source in sources.items():
                code=pathlib.Path(directory,name+'.c');binary=pathlib.Path(directory,name);code.write_text(source)
                subprocess.run(['gcc','-O0','-fno-builtin',str(code),'-o',str(binary)],check=True,capture_output=True)
                result=audit.references(subprocess.check_output(['readelf','--dyn-syms','--wide',str(binary)],text=True))
                self.assertTrue(result[{'regex':'regex','wide':'wideScanf','glob':'glob'}[name]])
if __name__=='__main__':unittest.main()
