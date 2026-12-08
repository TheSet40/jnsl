# Runs a runner of the shared suite and compares its answers with the expected ones:
# cmake -DRUNNER=<runner> -DNODE=<node> -DSUITE=<tests/> -DANSWERS=<file to write> -P shared_suite.cmake
execute_process(COMMAND ${RUNNER} ${SUITE}/compiled/cases.txt OUTPUT_FILE ${ANSWERS} RESULT_VARIABLE result)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "The runner failed: ${result}")
endif()
execute_process(COMMAND ${NODE} ${SUITE}/compare.mjs ${ANSWERS} u RESULT_VARIABLE result)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "The answers differ from the expected ones.")
endif()
