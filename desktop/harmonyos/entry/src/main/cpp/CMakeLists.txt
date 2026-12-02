cmake_minimum_required(VERSION 3.16)
project(mining_pcm LANGUAGES CXX)
add_library(mining_pcm SHARED DecodeFile.cpp RenderFile.cpp RenderBinding.cpp LiveBinding.cpp)
target_compile_features(mining_pcm PRIVATE cxx_std_17)
target_compile_options(mining_pcm PRIVATE -O2)
target_link_libraries(mining_pcm PRIVATE native_media_codecbase native_media_acodec
    native_media_core native_media_avsource native_media_avdemuxer ohaudio libace_napi.z.so)
