cmake_minimum_required(VERSION 3.16)
project(a9000-sdr VERSION 0.4.0 LANGUAGES C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

option(BUILD_SOAPYSDR "Build SoapySDR plugin if SoapySDR is installed" ON)
option(BUILD_TESTS "Build offline unit tests" ON)

find_package(PkgConfig REQUIRED)
pkg_check_modules(LIBUSB REQUIRED IMPORTED_TARGET libusb-1.0)
find_package(Threads REQUIRED)

set(A9000_LIB_SOURCES
    src/a9000_usb.c
    src/a9000_rf.c
    src/a9000_icap.c
    src/a9000_stream.c
)

add_library(a9000sdr SHARED ${A9000_LIB_SOURCES})
set_target_properties(a9000sdr PROPERTIES
    VERSION ${PROJECT_VERSION}
    SOVERSION 0
    POSITION_INDEPENDENT_CODE ON
)
target_include_directories(a9000sdr
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
        $<INSTALL_INTERFACE:include>
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src
)
target_compile_options(a9000sdr PRIVATE -Wall -Wextra -Werror -O2)
target_link_libraries(a9000sdr PUBLIC PkgConfig::LIBUSB Threads::Threads)

add_library(a9000sdr_static STATIC ${A9000_LIB_SOURCES})
set_target_properties(a9000sdr_static PROPERTIES
    OUTPUT_NAME a9000sdr
    POSITION_INDEPENDENT_CODE ON
)
target_include_directories(a9000sdr_static
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
        $<INSTALL_INTERFACE:include>
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/src
)
target_compile_options(a9000sdr_static PRIVATE -Wall -Wextra -Werror -O2)
target_link_libraries(a9000sdr_static PUBLIC PkgConfig::LIBUSB Threads::Threads)

# CLI receiver & panoramic scanner
add_executable(a9000_rx tools/a9000_rx.c)
target_compile_options(a9000_rx PRIVATE -Wall -Wextra -Werror -O2)
target_link_libraries(a9000_rx PRIVATE a9000sdr m)

add_executable(a9000_scan tools/a9000_scan.c)
target_compile_options(a9000_scan PRIVATE -Wall -Wextra -Werror -O2)
target_link_libraries(a9000_scan PRIVATE a9000sdr m)

add_executable(a9000_web tools/a9000_web.c)
target_compile_options(a9000_web PRIVATE -Wall -Wextra -Werror -O2)
target_link_libraries(a9000_web PRIVATE a9000sdr Threads::Threads m)

# Offline unit & integration tests
if(BUILD_TESTS)
    enable_testing()
    add_executable(test_decode tests/test_decode.c)
    target_include_directories(test_decode PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    target_compile_options(test_decode PRIVATE -Wall -Wextra -Werror -O2)
    target_link_libraries(test_decode PRIVATE a9000sdr_static m)
    add_test(NAME test_decode COMMAND test_decode)

    find_program(NODE_EXECUTABLE node)
    if(NODE_EXECUTABLE)
        add_test(NAME test_wasm_dsp
                 COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_wasm_dsp.mjs)
        add_test(NAME test_protocols
                 COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_protocols.mjs)
        add_test(NAME test_web_server
                 COMMAND ${NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_web_server.mjs $<TARGET_FILE:a9000_web>)
    endif()

    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_FOUND)
        add_test(NAME test_python_tools
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_python_tools.py)
    endif()
endif()

# Optional SoapySDR module
if(BUILD_SOAPYSDR)
    find_package(SoapySDR QUIET)
    if(SoapySDR_FOUND)
        message(STATUS "SoapySDR found (${SoapySDR_VERSION}): building SoapyA9000SDR plugin")
        add_subdirectory(soapy)
    else()
        message(STATUS "SoapySDR not found: skipping SoapyA9000SDR plugin")
    endif()
endif()

include(GNUInstallDirs)
configure_file(a9000sdr.pc.in ${CMAKE_CURRENT_BINARY_DIR}/a9000sdr.pc @ONLY)

install(TARGETS a9000sdr a9000sdr_static a9000_rx a9000_scan a9000_web
    LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
    ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
    RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
)
install(FILES include/a9000sdr.h DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
install(FILES ${CMAKE_CURRENT_BINARY_DIR}/a9000sdr.pc
    DESTINATION ${CMAKE_INSTALL_LIBDIR}/pkgconfig
)
install(PROGRAMS tools/a9000_spectrum.py tools/a9000_plot_scan.py DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY gui/web/ DESTINATION ${CMAKE_INSTALL_DATADIR}/a9000-sdr/web)
install(FILES udev/99-a9000-sdr.rules DESTINATION lib/udev/rules.d)

# CPack Debian (.deb) packaging
set(CPACK_PACKAGE_NAME "a9000-sdr")
set(CPACK_PACKAGE_VENDOR "Kitchen Sink Labs")
set(CPACK_PACKAGE_CONTACT "Kitchen Sink Labs <engineering@kitchensinklabs.com>")
set(CPACK_PACKAGE_HOMEPAGE_URL "https://github.com/kitchensinklabs/a9000-sdr")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY "Tri-band 2x2 MIMO wideband SDR driver, SoapySDR plugin, and WebGL2 analyzer for Netgear Nighthawk A9000 (MT7925U)")
set(CPACK_PACKAGE_VERSION ${PROJECT_VERSION})
set(CPACK_GENERATOR "DEB")
set(CPACK_DEBIAN_FILE_NAME DEB-DEFAULT)
set(CPACK_DEBIAN_PACKAGE_SECTION "hamradio")
set(CPACK_DEBIAN_PACKAGE_PRIORITY "optional")
set(CPACK_DEBIAN_PACKAGE_SHLIBDEPS ON)
set(CPACK_DEBIAN_PACKAGE_RECOMMENDS "python3, python3-numpy, python3-matplotlib")
set(CPACK_PACKAGING_INSTALL_PREFIX "/usr")
include(CPack)
