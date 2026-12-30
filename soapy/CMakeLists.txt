SOAPY_SDR_MODULE_UTIL(
    TARGET a9000Support
    SOURCES SoapyA9000SDR.cpp
    LIBRARIES a9000sdr
)
target_compile_options(a9000Support PRIVATE -Wall -Wextra -Werror -O2)
