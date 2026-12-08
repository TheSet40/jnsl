cmake_minimum_required(VERSION 3.16)
project(jnsl_search_cpp VERSION 2.0.0 LANGUAGES C CXX)

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  set(JNSL_SEARCH_CPP_IS_TOP_LEVEL ON)
else()
  set(JNSL_SEARCH_CPP_IS_TOP_LEVEL OFF)
endif()
option(JNSL_SEARCH_CPP_BUILD_TESTS "Build the runner of the shared suite and the tests of the C++ API" ${JNSL_SEARCH_CPP_IS_TOP_LEVEL})

# The C core, which gives every answer.
add_subdirectory(../c c)

# The wrapper is one header.
add_library(jnsl_search_cpp INTERFACE)
target_include_directories(jnsl_search_cpp INTERFACE include)
target_link_libraries(jnsl_search_cpp INTERFACE jnsl_search)
target_compile_features(jnsl_search_cpp INTERFACE cxx_std_17)

if(JNSL_SEARCH_CPP_BUILD_TESTS)
  enable_testing()

  # Standard C++17 without compiler extensions and with every warning.
  function(jnsl_search_cpp_test target source)
    add_executable(${target} ${source})
    target_link_libraries(${target} PRIVATE jnsl_search_cpp)
    set_target_properties(${target} PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED ON CXX_EXTENSIONS OFF)
    if(MSVC)
      target_compile_options(${target} PRIVATE /W4 /permissive-)
    else()
      target_compile_options(${target} PRIVATE -Wall -Wextra -pedantic)
    endif()
  endfunction()

  jnsl_search_cpp_test(jnsl_search_cpp_runner tests/runner.cpp)
  jnsl_search_cpp_test(jnsl_search_cpp_api_test tests/api_test.cpp)
  add_test(NAME api COMMAND jnsl_search_cpp_api_test)

  find_program(JNSL_NODE node)
  if(JNSL_NODE)
    add_test(NAME shared_suite COMMAND ${CMAKE_COMMAND}
      -DRUNNER=$<TARGET_FILE:jnsl_search_cpp_runner>
      -DNODE=${JNSL_NODE}
      -DSUITE=${CMAKE_CURRENT_SOURCE_DIR}/../tests
      -DANSWERS=${CMAKE_CURRENT_BINARY_DIR}/answers.txt
      -P ${CMAKE_CURRENT_SOURCE_DIR}/../c/tests/shared_suite.cmake)
  else()
    message(STATUS "node not found: the shared suite is not a test of this build (see tests/README.md)")
  endif()
endif()
